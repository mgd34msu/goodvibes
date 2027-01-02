import { createHash, randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import type { AsyncLocalStorage } from 'node:async_hooks';
import {
  CACHE_AT_CLAUDE,
  CHAT_IS_CLOSED,
  HOUR_AT_CLAUDE,
  METHOD_FIELD,
  noSuchChat,
  unrefTimer,
  isSwitchOn,
  KEEP_AT_PROVIDER,
  type PermissionMode,
} from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { countPdfPages } from '@goodvibes/documents/pdf';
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
  SteerNotSentError,
  withAccount,
  type AgentDriver,
  type DriverModelList,
  type ProgramAccount,
} from '@goodvibes/driver-core';
import {
  NativeAgentDriver,
  type DecisionRouterTier,
  type KeepaliveSettings,
} from '@goodvibes/driver-native';
import { FleetCoordinator, takesNoMessages, type FleetProcessNode, type FleetRemoteControlHandler } from '@goodvibes/fleet';
import { settingsOfRun, type EventSink, type SessionEngine } from '@goodvibes/kernel';
import { isAcpAgentAllowed, notInManagedPolicy, type ExposureTracker, type ManagedPolicy, type PolicyGate } from '@goodvibes/policy';
import { assertSafeServiceBaseUrl, realPath } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  createHttpEmbeddingProvider,
  HASHED_EMBEDDING_PROVIDER,
  type EmbeddingProvider,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import {
  isAdminPrincipal,
  isPeerPrincipal,
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  requestPrincipalStorage,
  withKeyedLock,
} from './auth-principals.ts';
import { antigravity, claudeCode, codex, muse, openCode, type AccountDriversDeps } from './account-drivers.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import type { IntoReplies } from './mid-reply-messages.ts';
import type { ContextEdits } from './model-conversation.ts';
import type { ProgramActivities } from './program-activity.ts';
import { DaemonAutoUpdater } from './auto-updater.ts';
import type { BootRollbackCoordinator } from './boot-rollback.ts';
import { createDaemonClusterBridges } from './cluster-bridges.ts';
import type { CodeIndexes } from './code-indexes.ts';
import { savedEndpoints } from './connections.ts';
import { dateAndBranch } from './date-and-branch.ts';
import type {
  ActiveSubscriptionFlow,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
} from './daemon-context.ts';
import { ensureSessionProvenanceSchema } from './daemon-migrations.ts';
import { OWN_PACKAGE, packagesFolder } from './desktop-package.ts';
import { createDaemonHandoffV2Service } from './handoff-v2.ts';
import { ExternalProtocolsHandler } from './external-protocols.ts';
import { createDaemonOidcAuthService } from './oidc-routes.ts';
import { createDaemonExecutionRuntime, isExecutionReservedHttpPath } from './execution-runtime.ts';
export { isExecutionReservedHttpPath };
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { ProgramAccounts } from './program-accounts.ts';
import { resolveDefaultRollbackTargets, resolveRuntimeBinaryPath } from './rollback-targets.ts';
import { createDaemonShareAndRoomsService } from './share-links-and-rooms.ts';
import { ownPrices } from './usage-history.ts';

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
    return realPath(resolved);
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

const EMBEDDING_PROVIDER_KEYS: Readonly<Record<string, string>> = {
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  mistral: 'MISTRAL_API_KEY',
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
  readonly codeIndexes: CodeIndexes;
}): DaemonEmbeddingController {
  const { sink, secrets, live, codeIndexes } = deps;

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

  const resolveEmbeddingsApiKey = (
    cfg: NonNullable<ReturnType<typeof resolveEffectiveEmbeddingConfig>>,
    explicitKey: string | undefined,
    providerVaultKey: string | undefined,
  ): string | undefined => {
    // Ollama has no keys.
    if (cfg.providerId === 'ollama') return undefined;
    /** Whether the person said for which address or provider alone the key is, and that is another one. */
    const isForAnother = (setting: string, here: string): boolean => {
      const only = sink.getSetting<unknown>(setting, null);
      return typeof only === 'string' && only.trim() !== '' && only.trim() !== here;
    };
    if (!explicitKey || isForAnother('embeddings.apiKeyOrigin', cfg.origin) || isForAnother('embeddings.apiKeyProvider', cfg.providerId)) {
      return providerVaultKey;
    }
    const here = { providerId: cfg.providerId, origin: cfg.origin, keyHash: createHash('sha256').update(explicitKey).digest('hex').slice(0, 16) };
    const first = sink.getSetting<Partial<typeof here> | null>(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, null);
    if (first?.keyHash !== here.keyHash) {
      if (!sink.isClosed()) sink.setSetting(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, here);
      return explicitKey;
    }
    // It goes along to another provider, unless the key of that one is known.
    const isElsewhere = first.providerId !== here.providerId || first.origin !== here.origin;
    return isElsewhere && providerVaultKey && here.origin === CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId] ? providerVaultKey : explicitKey;
  };

  const resolveEmbeddingProvider = (): EmbeddingProvider => {
    const cfg = resolveEffectiveEmbeddingConfig();
    if (!cfg) return HASHED_EMBEDDING_PROVIDER;
    const explicitKey =
      secrets.resolveRef('EMBEDDINGS_API_KEY')
      ?? secrets.resolveRef('embeddings.apiKey');
    const ownKey = EMBEDDING_PROVIDER_KEYS[cfg.providerId];
    const providerVaultKey = ownKey && secrets.resolveRef(ownKey);
    const apiKey = resolveEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
    return buildEmbeddingProviderWithApiKey(cfg, apiKey);
  };

  const resolveEmbeddingProviderAsync = async (): Promise<EmbeddingProvider> => {
    const cfg = resolveEffectiveEmbeddingConfig();
    if (!cfg) return HASHED_EMBEDDING_PROVIDER;
    const explicitKey =
      (await secrets.resolveRefAsync('EMBEDDINGS_API_KEY').catch(() => undefined))
      ?? (await secrets.resolveRefAsync('embeddings.apiKey').catch(() => undefined));
    const ownKey = EMBEDDING_PROVIDER_KEYS[cfg.providerId];
    const providerVaultKey = ownKey && await secrets.resolveRefAsync(ownKey).catch(() => undefined);
    const apiKey = resolveEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
    return buildEmbeddingProviderWithApiKey(cfg, apiKey);
  };

  const applyEmbeddingProvider = (next: EmbeddingProvider): void => {
    try { live.memoryHandle?.store.setEmbeddingProvider(next); } catch { /* ignore */ }
    try { live.knowledgeStore?.setEmbeddingProvider(next); } catch { /* ignore */ }
    try { codeIndexes.setEmbeddingProvider(next); } catch { /* ignore */ }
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
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly markDelegatedChild: (sessionId: string, depth: number) => void;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  /** An agent of `parentSessionId` or a copy of it is answered by the user when that one is. */
  readonly markTriggerOrigin: (sessionId: string, parentSessionId?: string) => void;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  /** The user started the workflow this session works for, so what it asks goes to them although no person began it. */
  readonly markAnsweredByUser: (sessionId: string) => void;
  /** The user writes in this session. When a schedule or an event began it, what it asks goes to them from now on. */
  readonly noteUserWrites: (sessionId: string) => void;
  readonly isAnsweredByUser: (sessionId: string) => boolean;
  /** Whether nobody can be asked anything in this session. */
  readonly isUnattended: (sessionId: string) => boolean;
  /** Whether a schedule, a trigger, a workflow or an agent began the session, and not a person, here or in a channel. */
  readonly worksByItself: (sessionId: string) => boolean;
  /** Settles when the reply that a trigger began in this session has ended. */
  readonly whenTriggerReplyEnded: (sessionId: string) => Promise<void>;
  readonly triggerReplyEnded: (sessionId: string) => void;
}

export function createSessionProvenanceTracker(deps: {
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly isCutOffByPause: (sessionId: string) => boolean;
  /** Whether somebody else writes in it, through a channel. */
  readonly hasOtherParty: (sessionId: string) => boolean;
}): SessionProvenanceTracker {
  const { sink, live, isCutOffByPause, hasOtherParty } = deps;
  const delegatedChildSessions = new Set<string>();
  const delegationDepth = new Map<string, number>();
  const triggerOriginSessions = new Set<string>();
  const answeredByUser = new Set<string>();
  /** What is to be told when a reply that a trigger began has ended, by its session. */
  const triggerReplies = new Map<string, () => void>();

  // Durably persist trigger-origin provenance, delegated-child status, and delegation depth
  // across daemon restarts so unattended policy profiles, trigger re-entry guards, and
  // MAX_DELEGATE_DEPTH cannot be downgraded or reset by a restart.
  ensureSessionProvenanceSchema(sink.db);
  for (const row of sink.db.query<{
    session_id: string;
    is_trigger_origin: number;
    is_delegated_child: number;
    delegation_depth: number;
    is_answered_by_user: number;
  }, []>(
    'SELECT session_id, is_trigger_origin, is_delegated_child, delegation_depth, is_answered_by_user FROM daemon_session_provenance',
  ).all()) {
    const existingSess = sink.getSession(row.session_id);
    if (!existingSess) continue;
    if (row.is_trigger_origin === 1) {
      triggerOriginSessions.add(row.session_id);
    }
    if (row.is_answered_by_user === 1) answeredByUser.add(row.session_id);
    if (row.delegation_depth > 0) {
      delegationDepth.set(row.session_id, row.delegation_depth);
    }
    if (
      row.is_delegated_child === 1
      && existingSess.status !== 'closed'
      && (Boolean(existingSess.activeTurnId) || isCutOffByPause(row.session_id) || sink.listQueued(row.session_id).length > 0)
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
      readonly isAnsweredByUser?: boolean | undefined;
    },
  ): void => {
    if (live.daemonStopped || sink.isClosed()) return;
    try {
      const existing = sink.db.query<{
        is_trigger_origin: number;
        is_delegated_child: number;
        delegation_depth: number;
        is_answered_by_user: number;
      }, [string]>(
        'SELECT is_trigger_origin, is_delegated_child, delegation_depth, is_answered_by_user FROM daemon_session_provenance WHERE session_id = ?',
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
      const nextAnswered = patch.isAnsweredByUser !== undefined
        ? (patch.isAnsweredByUser ? 1 : 0)
        : (existing?.is_answered_by_user ?? (answeredByUser.has(sessionId) ? 1 : 0));
      sink.db.query(
        `INSERT INTO daemon_session_provenance (session_id, is_trigger_origin, is_delegated_child, delegation_depth, is_answered_by_user, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           is_trigger_origin = excluded.is_trigger_origin,
           is_delegated_child = excluded.is_delegated_child,
           delegation_depth = excluded.delegation_depth,
           is_answered_by_user = excluded.is_answered_by_user,
           updated_at = excluded.updated_at`,
      ).run(sessionId, nextTrigger, nextDelegated, nextDepth, nextAnswered, Date.now());
    } catch {
      // Non-fatal if DB closed during shutdown
    }
  };

  const deleteSessionProvenance = (sessionId: string): void => {
    answeredByUser.delete(sessionId);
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
    const isAnswered = parentSessionId !== undefined && answeredByUser.has(parentSessionId);
    if (isAnswered) answeredByUser.add(sessionId);
    persistSessionProvenance(sessionId, { isTriggerOrigin: true, ...(isAnswered ? { isAnsweredByUser: true } : {}) });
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

  const markAnsweredByUser = (sessionId: string): void => {
    answeredByUser.add(sessionId);
    persistSessionProvenance(sessionId, { isAnsweredByUser: true });
  };

  const isUnattended = (sessionId: string): boolean => {
    if (answeredByUser.has(sessionId) || !isTriggerOrigin(sessionId)) return false;
    // An agent can have been at work already when the user wrote in the chat it belongs to.
    const parentSessionId = sink.getSession(sessionId)?.parentSessionId;
    return parentSessionId === undefined || !isTriggerOrigin(parentSessionId) || isUnattended(parentSessionId);
  };

  const whenTriggerReplyEnded = (sessionId: string): Promise<void> => new Promise((ended) => { triggerReplies.set(sessionId, ended); });

  const triggerReplyEnded = (sessionId: string): void => {
    const ended = triggerReplies.get(sessionId);
    triggerReplies.delete(sessionId);
    ended?.();
  };

  return {
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    deleteSessionProvenance,
    markDelegatedChild,
    releaseDelegatedChild,
    markTriggerOrigin,
    isTriggerOrigin,
    markAnsweredByUser,
    noteUserWrites: (sessionId) => {
      if (isTriggerOrigin(sessionId) && !answeredByUser.has(sessionId) && !hasOtherParty(sessionId)) markAnsweredByUser(sessionId);
    },
    isAnsweredByUser: (sessionId) => answeredByUser.has(sessionId),
    isUnattended,
    worksByItself: (sessionId) => delegationDepth.has(sessionId) || (isTriggerOrigin(sessionId) && !hasOtherParty(sessionId)),
    whenTriggerReplyEnded,
    triggerReplyEnded,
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
  readonly programAccounts: Pick<ProgramAccounts, 'start' | 'startNow'>;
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
  readonly pendingContextEdits: ContextEdits;
  readonly turnVirtualModelOverridesStorage: AsyncLocalStorage<{
    readonly fallbackModels?: readonly string[] | undefined;
    readonly tierModels?: Partial<Record<DecisionRouterTier, string>> | undefined;
  }>;
  readonly secretValuesProvider: () => readonly string[];
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly getActiveTurnSignal: (sessionId: string) => AbortSignal | undefined;
  readonly permissionModeOf: (sessionId: string) => PermissionMode;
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
    permissionModeOf,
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
  /** Those of the run that this is for, if it has some, with the model of a plugin's own in place of its name. */
  const tierModelsNow = (): Partial<Record<DecisionRouterTier, string>> => {
    const resolved = turnVirtualModelOverridesStorage.getStore()?.tierModels;
    const isOfRun = settingsOfRun()?.get('routing.tierModels') !== undefined;
    return resolved || isOfRun ? { ...(isOfRun ? readTierModelsFromSettings() : liveTierModels), ...resolved } : liveTierModels;
  };
  const effectiveTierModelsProxy: Partial<Record<DecisionRouterTier, string>> = new Proxy(liveTierModels, {
    get: (_target, prop) => Reflect.get(tierModelsNow(), prop) as unknown,
    ownKeys: () => Reflect.ownKeys(tierModelsNow()),
    getOwnPropertyDescriptor: (_target, prop) => Reflect.getOwnPropertyDescriptor(tierModelsNow(), prop),
  });
  const positiveSetting = (key: string): number | undefined => {
    const stored = sink.getSetting<unknown>(key, undefined);
    return typeof stored === 'number' && Number.isFinite(stored) && stored > 0 ? stored : undefined;
  };
  const cacheKeepalive = (): KeepaliveSettings => ({
    isOn: isSwitchOn(KEEP_AT_PROVIDER, sink.getSetting<unknown>(KEEP_AT_PROVIDER.key, undefined)),
    everyMinutes: positiveSetting('promptCache.warming.intervalMinutes'),
    atMostMinutes: positiveSetting('promptCache.warming.maxIdleWindowMinutes'),
    budgetUsd: positiveSetting('promptCache.warming.budgetAlertUsd'),
  });

  let nativeDriver: NativeAgentDriver | undefined;
  let claudeDriver: ClaudeCodeAgentDriver | undefined;
  const drivers = new DriverRegistry();
  const harnessProviderService = new HarnessProviderService((id) => drivers.get(id), {
    ...(dbPath !== ':memory:' ? { modelsFile: join(dataDir, 'program-models.json') } : {}),
  });

  if (options.customDrivers && options.customDrivers.length > 0) {
    for (const d of options.customDrivers) drivers.register(d);
  } else {
    // Expose only direct-declarable tools (`exposure !== 'codemode'`) to provider tool schemas while keeping
    // ALL tools (including `exposure === 'codemode'`) invokable inside QuickJS `codemode`.
    const directToolsRegistry = new Proxy(tools, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return (sessionId?: string) => target.listDirectTools(sessionId);
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function'
          ? (...args: unknown[]) => Reflect.apply(value as (...fnArgs: unknown[]) => unknown, target, args)
          : value;
      },
    });
    nativeDriver = new NativeAgentDriver({
      tools: directToolsRegistry,
      exposure,
      taintLedger: policy.taintLedger,
      judgmentPort: () => live.currentJudgmentPort,
      resolveEndpoint: (model) => pluginHost.resolveProviderEndpoint(model),
      secretResolver: (k) => secrets.resolveRef(k),
      secretResolverAsync: (k) => secrets.resolveRefAsync(k),
      outsideKey: (k) => secrets.outsideKey(k),
      saveSecrets: (changes) => { secrets.setAll(changes); },
      // Why a server of one's own did not answer names its address.
      secretValuesProvider: () => secrets.withoutServers(secretValuesProvider()),
      requireOsContainment: () => policy.requiresOsContainment(),
      isSandboxOff: () => sink.getSetting<unknown>('safety.sandbox', true) === false,
      permissionModeOf,
      customProvidersPath: join(dataDir, 'providers.json'),
      savedEndpoints: () => savedEndpoints(sink),
      contextWindowOverridesPath: dbPath !== ':memory:' ? join(dataDir, 'context-window-overrides.json') : undefined,
      modelCatalogCacheDir: dbPath !== ':memory:' ? join(dataDir, 'cache') : undefined,
      ownPrices: () => ownPrices(sink),
      aboutNow: (folder, isOwner) => dateAndBranch(folder, isOwner ? live.ownerProfileStore?.get()?.timezone : undefined),
      // Read with each request, so that a change counts at once.
      cacheConfig: {
        get enabled() { return isSwitchOn(CACHE_AT_CLAUDE, sink.getSetting<unknown>(CACHE_AT_CLAUDE.key, undefined)); },
        get stableTtl() {
          const kept = sink.getSetting<unknown>(HOUR_AT_CLAUDE.key, undefined) ?? sink.getSetting<unknown>('promptCache.extended1hTtl', undefined);
          return isSwitchOn(HOUR_AT_CLAUDE, kept) ? '1h' : '5m';
        },
      },
      cacheKeepalive,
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
        }, compactSignal);
        return { allow: pluginRes.allowed, ...(pluginRes.reason ? { reason: pluginRes.reason } : {}) };
      },
      onPostCompact: async (hctx) => {
        // An edit that names its message by position counts the messages from before the summary.
        const edits = pendingContextEdits.get(hctx.sessionId);
        if (edits?.some((e) => e.targetMessageId === undefined)) {
          pendingContextEdits.set(hctx.sessionId, edits.filter((e) => e.targetMessageId !== undefined));
        }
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
        }, compactSignal).catch(() => {});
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
        throw new Error(`${notInManagedPolicy(managedPolicy, 'every agent that speaks ACP')} Choose one of those it allows.`);
      }
    };
    claudeDriver = new ClaudeCodeAgentDriver({
      stateDir: dataDir,
      requireOsContainment: requireOsContainmentFn,
      onAuthChanged: () => harnessProviderService.accountChanged('claude-code', {}),
      countPdfPages,
    });
    // Built per session, so the permission mode is clamped live and a session started from a channel gets a read-only ceiling.
    const baseAcpDriver = new AcpAgentDriver({ stateDir: dataDir, requireOsContainment: requireOsContainmentFn });
    const asSetUp = ({ acpAgentId }: ProgramAccount): Pick<DynamicAcpLaunchOptions, 'program' | 'arguments' | 'env'> => {
      const set = programAccounts.startNow({ driverId: 'acp', acpAgentId });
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
      firstMethod: ({ acpAgentId }) => programAccounts.startNow({ driverId: 'acp', acpAgentId })?.fields[METHOD_FIELD],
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
          .map((acpAgentId): ProgramAccount => ({ acpAgentId }));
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
      openConversations: async (asked) => acpAccounts.driver(allowed(asked)).openConversations(asked),
      probeModels: async (account = {}) => {
        try {
          const list = await acpAccounts.driver(allowed(account)).probeModels(account);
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
      hasStoredValues: (account) => acpAccounts.hasValues(account),
      dispose: () => { acpAccounts.dispose(); },
      startSession: async (sessionOpts) => {
        const account: ProgramAccount = { acpAgentId: sessionOpts.acpAgentId };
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
    drivers.register(withAccount(dynamicAcpDriver, { accounts: programAccounts, create: () => dynamicAcpDriver }));
    drivers.register(antigravity(accountDeps));
  }

  const updatePromptCacheWarming = (): void => { nativeDriver?.keepaliveChanged(); };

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
  readonly live: DaemonLiveServices;
  readonly pausedFleetSessions: Set<string>;
  readonly idleDriverSessions: IdleDriverSessions;
  readonly programActivities: ProgramActivities;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly noteUserWrites: (sessionId: string) => void;
  readonly assertSessionTurnDriverAllowed: DaemonContext['assertSessionTurnDriverAllowed'];
  readonly intoReplies: () => IntoReplies;
  readonly onRemoteControl?: FleetRemoteControlHandler | undefined;
}): FleetCoordinator {
  const {
    sink,
    engine,
    live,
    pausedFleetSessions,
    idleDriverSessions,
    programActivities,
    sessionMutationLocks,
    releaseDelegatedChild,
    noteUserWrites,
    assertSessionTurnDriverAllowed,
    intoReplies,
    onRemoteControl,
  } = deps;

  const endPause = (sessionId: string): void => {
    pausedFleetSessions.delete(sessionId);
    engine.dropPausedTurn(sessionId);
  };

  const takeMessage = async (node: FleetProcessNode, message: string, messageId: string = randomUUID()): Promise<boolean> => {
    if (!node.sessionId) throw takesNoMessages(node);
    const targetSessionId = node.sessionId;
    // Counted from before any wait: a Stop from here on also holds for this steer.
    const stops = engine.stopCount(targetSessionId);
    const assertNotStopped = (): void => {
      if (engine.stopCount(targetSessionId) !== stops) throw new SteerNotSentError();
    };
    return withKeyedLock(sessionMutationLocks, targetSessionId, async () => {
      if (live.daemonStopped || sink.isClosed()) return false;
      const sess = sink.getSession(targetSessionId);
      if (!sess) throw noSuchChat();
      if (sess.status === 'closed') throw new Error(CHAT_IS_CLOSED);
      await assertSessionTurnDriverAllowed(sess, message);
      assertNotStopped();
      const caller = requestPrincipalStorage.getStore();
      if (caller && !isPeerPrincipal(caller)) noteUserWrites(targetSessionId);
      if (isAdminPrincipal(caller)) {
        live.activePaymentsHandle?.wroteForBank(targetSessionId, message);
        programActivities.elsewhere?.chats.noteByUser(targetSessionId, messageId);
      }
      const steerOpts = { explicitOwnerTurn: true, messageId };
      if (pausedFleetSessions.has(targetSessionId)) {
        // Priority-enqueue at position 0 (rather than tail) while paused
        engine.steerMessage(targetSessionId, message, undefined, steerOpts);
        return true;
      }
      const into = await intoReplies().put({ sessionId: targetSessionId, content: message, messageId, assertNotStopped });
      if (typeof into === 'object') return true;
      if (live.daemonStopped || sink.isClosed()) return false;
      // The message as it was written: the hooks for it run once more when its own turn begins.
      assertNotStopped();
      if (into === 'ends') engine.sendMessage(targetSessionId, message, steerOpts);
      // Interrupts the running reply, or starts one.
      else engine.steerMessage(targetSessionId, message, undefined, steerOpts);
      return true;
    });
  };

  const fleet = new FleetCoordinator(sink, {
    ...(onRemoteControl ? {
      onRemoteControl: async (node, verb, payload) => {
        const { sessionId } = node;
        // An agent that has ended goes on with a message as any other chat does, wherever it worked.
        if (verb === 'steer' && sessionId !== undefined && !programActivities.elsewhere?.worksElsewhere(sessionId)) return takeMessage(node, payload?.text ?? '');
        return onRemoteControl(node, verb, payload);
      },
    } : {}),
    pausedSessions: pausedFleetSessions,
    onStopNode: (node) => {
      if (node.sessionId) {
        endPause(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        programActivities.stop(node.sessionId);
      }
    },
    onInterruptNode: (node) => {
      if (node.sessionId) {
        endPause(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        programActivities.stop(node.sessionId);
      }
    },
    onKillNode: (node) => {
      if (node.sessionId) {
        endPause(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        engine.cancelTurn(node.sessionId);
        void idleDriverSessions.closeOf(node.sessionId);
      }
    },
    onChatStoppedByUser: (sessionId) => {
      if (sink.listQueued(sessionId).length === 0) return;
      // What waits goes out as after any other Stop: now, or once the reply that was stopped has ended.
      fleet.clearSessionTerminated(sessionId);
      engine.drainSessionQueue(sessionId);
    },
    onPauseNode: (node) => {
      if (!node.sessionId || pausedFleetSessions.has(node.sessionId)) return;
      pausedFleetSessions.add(node.sessionId);
      // Resumed and paused again, before what the first pause cut off has ended.
      if (!engine.isCutOffByPause(node.sessionId)) programActivities.stop(node.sessionId);
      fleet.showPause(node.sessionId, 'paused', { exceptNodeId: node.id });
      live.contractsEngine?.noteSessionChange(node.sessionId);
    },
    onResumeNode: (node) => {
      if (!node.sessionId) return false;
      const sid = node.sessionId;
      pausedFleetSessions.delete(sid);
      // Resumed so soon that the paused turn has not ended yet, what it was at work on, or what waits, comes next.
      const goesOn = engine.drainSessionQueue(sid) || Boolean(sink.getSession(sid)?.activeTurnId);
      fleet.showPause(sid, goesOn ? 'running' : 'idle', { exceptNodeId: node.id });
      live.contractsEngine?.noteSessionChange(sid);
      return goesOn;
    },
    onSteerNode: takeMessage,
  });

  return fleet;
}

export function createDaemonAutoUpdater(deps: {
  readonly options: DaemonOptions;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly bootRollback: BootRollbackCoordinator;
  readonly dataDir: string;
  readonly runningModules: () => readonly string[];
  readonly isDaemonIdle: () => boolean;
  /** Whether another machine is at work in this chat. */
  readonly isShownOnly: (sessionId: string) => boolean;
  readonly getStopDaemon: () => (() => Promise<void>) | undefined;
}): DaemonAutoUpdater {
  const { options, sink, live, bootRollback, dataDir, runningModules, isDaemonIdle, isShownOnly, getStopDaemon } = deps;
  const defaultUpdaterBinaryPath = options.autoUpdate?.binaryPath
    ? resolveRuntimeBinaryPath(options.autoUpdate.binaryPath)
    : resolveDefaultRollbackTargets(options, dataDir)?.[0]?.path;
  return new DaemonAutoUpdater({
    currentVersion: DAEMON_VERSION,
    ...(options.autoUpdate ?? {}),
    ...(defaultUpdaterBinaryPath ? { binaryPath: defaultUpdaterBinaryPath } : {}),
    ...(OWN_PACKAGE && defaultUpdaterBinaryPath === OWN_PACKAGE.place ? { desktopApp: { package: OWN_PACKAGE, packages: packagesFolder(dataDir) } } : {}),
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
        if ((s.status === 'running' || s.status === 'waiting_approval') && !isShownOnly(s.id)) {
          active.push(`session:${s.id}`);
        }
      }
      if (active.length === 0 && sink.getNextOutboxDelayMs() !== null) {
        active.push('outbox:pending');
      }
      return active;
    }),
    firstStartNeeds: options.autoUpdate?.firstStartNeeds ?? ((folder) => bootRollback.dbBackupNeeds(folder)),
    dataDir,
    getRejectedVersion: options.autoUpdate?.getRejectedVersion ?? (() => bootRollback.getRejectedVersion()),
    stopGracefully: options.autoUpdate?.stopGracefully ?? (async () => { await getStopDaemon()?.(); }),
    onInstalled: (fromVersion, toVersion) => {
      bootRollback.recordPreviousVersion(fromVersion, toVersion, runningModules());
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
  const clusterBridges = createDaemonClusterBridges(() => daemonCtx);
  daemonCtx.clusterBridges = clusterBridges;
  daemonCtx.programActivities.elsewhere = clusterBridges;
  daemonCtx.engine.setTurnsElsewhere(clusterBridges.chats);
  daemonCtx.handoffV2 = createDaemonHandoffV2Service(daemonCtx);
  daemonCtx.shareAndRooms = createDaemonShareAndRoomsService(daemonCtx);
  daemonCtx.oidcAuth = createDaemonOidcAuthService(daemonCtx);
  daemonCtx.execution = createDaemonExecutionRuntime(daemonCtx);
  if (cleanupRefs) cleanupRefs.execution = daemonCtx.execution;
  acpRegistryByDriverRegistry.set(daemonCtx.drivers, daemonCtx.execution.acpRegistry);
  daemonCtx.externalProtocols = new ExternalProtocolsHandler(daemonCtx);
}
