import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalScopeSchema,
  AttachmentRecordSchema,
  AUTONOMY_LEVEL_SPECS,
  AutonomyLevelSchema,
  autonomyLevelToPermissionMode,
  defineModule,
  DriverIdSchema,
  EventDomainSchema,
  getAutonomyLevelSpec,
  getEventDomain,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  RENDER_GRADE_SESSION_DOMAINS,
  type AutonomyLevel,
  type DriverId,
  type EventDomain,
  type EventEnvelope,
  type GoodVibesModule,
  type ModuleManifest,
  type PermissionMode,
  type ReasoningEffort,
  type RiskClass,
} from '@goodvibes/contracts';
import { AcpAgentDriver } from '@goodvibes/driver-acp';
import { AntigravityAgentDriver, ANTIGRAVITY_TESTING_NOTE } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver } from '@goodvibes/driver-codex';
import {
  detectUnverifiableCommand,
  DriverRegistry,
  HarnessProviderService,
  type AgentDriver,
  type DriverMcpServerSpec,
  type DriverSession,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import { BUILTIN_PROVIDERS, NativeAgentDriver, pollDeviceCodeOAuth, startDeviceCodeOAuth } from '@goodvibes/driver-native';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import { createFleetModule, FleetCoordinator } from '@goodvibes/fleet';
import { createForgeGitHubModule, GitHubForgeService } from '@goodvibes/forge-github';
import { importFromV3 } from '@goodvibes/import-v3';
import {
  createSystemOnePort,
  DEFAULT_MODEL,
  endpointKind,
  HOSTED_BASE_URL,
  SqliteDecisionLog,
  withDecisionLog,
  type JudgmentAdapterKind,
  type JudgmentConfig,
  type JudgmentFallback,
  type JudgmentPort,
} from '@goodvibes/judgment';
import {
  acquireHomeSingleWriterLock,
  EventSink,
  KernelWsHub,
  ModuleRegistry,
  SessionEngine,
  sweepStaleWebSocketOutboxes,
  WebSocketOutbox,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import type { CiWatchService } from '@goodvibes/mod-ci-watch';
import type { ContractEngine } from '@goodvibes/mod-contracts';
import type { HookChainEngine } from '@goodvibes/mod-hooks';
import {
  buildTurnKnowledgeInjection,
  TurnInjectionHistory,
  type KnowledgeGraphStore,
} from '@goodvibes/mod-knowledge';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { ObserveService } from '@goodvibes/mod-observe';
import type { OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import type { PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import { intersectModeCeiling, type PeerLinkStore } from '@goodvibes/mod-peer-links';
import type { PowerManager } from '@goodvibes/mod-power';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import type { TriggerEngine } from '@goodvibes/mod-triggers';
import type { WatcherRegistry } from '@goodvibes/mod-watchers';
import {
  createJudgmentPolicyEvaluator,
  ExposureTracker,
  findLocalCalibrationRecord,
  gateRegistry,
  platformDecisionRegistry,
  PolicyGate,
  type StakesTieredPorts,
} from '@goodvibes/policy';
import { createPreviewModule, PreviewRegistry } from '@goodvibes/preview';
import { createPtyModule, PtyManager } from '@goodvibes/pty';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, assertSafeServiceBaseUrlResolved, assertSafeWorkspaceDir, assertWithinWorkspace, discoverLocalOpenAiRuntimes, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { createSecretsModule, EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  CodeIndexReindexScheduler,
  CodeIndexStore,
  createBuiltinCoreTools,
  createCodebaseTools,
  createCodemodeTools,
  createMcpAutonomousElicitationHandler,
  createUniversalHttpMcpHandler,
  expandWorkspaceAtFileMentions,
  McpHttpClient,
  type McpOAuthTokenRecord,
  mcpOAuthSecretKey,
  McpStdioPluginClient,
  McpToolPinStore,
  stopAllBackgroundProcesses,
  ToolRegistry,
} from '@goodvibes/tools-core';
import { createHiddenCheckpoint, createVcsGitModule, restoreHiddenCheckpoint } from '@goodvibes/vcs-git';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import { BootRollbackCoordinator, BootRollbackTriggeredError, type RollbackTargetFile } from './boot-rollback.ts';
import { DaemonAutoUpdater, type DaemonAutoUpdaterOptions } from './auto-updater.ts';

const DAEMON_VERSION = '4.0.0-alpha.1';

function resolveDefaultRollbackTargets(options: DaemonOptions): readonly RollbackTargetFile[] | undefined {
  if (options.rollbackTargets !== undefined) return options.rollbackTargets;
  if (options.autoUpdate?.binaryPath) {
    return [{ label: basename(options.autoUpdate.binaryPath), path: options.autoUpdate.binaryPath }];
  }
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase && !execBase.startsWith('bun') && !execBase.startsWith('node')) {
    return [{ label: execBase, path: process.execPath }];
  }
  return undefined;
}

const FORBIDDEN_WORKSPACE_PREFIXES = ['/etc/', '/usr/', '/bin/', '/sbin/', '/proc/', '/sys/', '/dev/', '/boot/', '/root/', '/private/etc/'];

function validateWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath.trim());
  assertSafeWorkspaceDir(resolved, 'workspace/worktree path');
  const real = resolvePathThroughSymlinks(resolved);
  for (const c of [resolved, real]) {
    if (!c || FORBIDDEN_WORKSPACE_PREFIXES.some((prefix) => c.startsWith(prefix))) {
      throw new Error(`Refused restricted workspace/worktree path: "${resolved}"`);
    }
  }
  return resolved;
}

function normalizeHostWithDefaultPort(rawHost: string, protocol: string): string {
  const first = rawHost.split(',')[0]?.trim().toLowerCase() ?? '';
  if (protocol === 'https:' && first.endsWith(':443')) return first.slice(0, -4);
  if (protocol === 'http:' && first.endsWith(':80')) return first.slice(0, -3);
  return first;
}

function isAllowedWsOrigin(
  origin: string | null,
  options?: {
    readonly trustProxy?: boolean | undefined;
    readonly forwardedHost?: string | null | undefined;
    readonly allowedRemoteOrigins?: readonly string[] | undefined;
  },
): boolean {
  if (!origin) return true; // Non-browser CLI/Tauri/native WS clients
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === 'tauri:' || parsed.protocol === 'goodvibes:') return true;
    const h = parsed.hostname.toLowerCase();
    if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]' || h === 'tauri.localhost') {
      return true;
    }
    // Only trust same-origin HTTPS reverse-proxy hosts when operator explicitly enables `remote.trustProxy`
    // (preventing DNS-rebinding attacks against the default local-only daemon).
    if (options?.trustProxy && parsed.protocol === 'https:' && options.forwardedHost) {
      const fwdHost = normalizeHostWithDefaultPort(options.forwardedHost, 'https:');
      if (fwdHost && parsed.host.toLowerCase() === fwdHost) {
        return true;
      }
    }
    const normalizedOrigin = parsed.origin.toLowerCase();
    for (const allowed of options?.allowedRemoteOrigins ?? []) {
      const clean = allowed.trim().toLowerCase().replace(/\/+$/, '');
      if (!clean) continue;
      if (clean === normalizedOrigin) return true;
      // Wildcard domain allowlist entries (e.g. `https://*.tailnet.ts.net` or `*.tailnet.ts.net`) require HTTPS
      if (parsed.protocol === 'https:') {
        const suffix = clean.startsWith('https://*.')
          ? clean.slice('https://*'.length)
          : clean.startsWith('*.')
            ? clean.slice(1)
            : '';
        if (suffix && h.endsWith(suffix) && h.length > suffix.length) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    'content-security-policy':
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self' ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*;",
  };
}

export interface OptInModuleEntry {
  readonly manifest: ModuleManifest;
  readonly create: () => GoodVibesModule;
}

export interface DaemonOptions {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly token?: string | undefined;
  readonly webDistDir?: string | undefined;
  readonly writeDiscoveryFile?: boolean | undefined;
  /** Enforce single-writer SQLite home lock on `dataDir` (default `true` for file-backed DBs). */
  readonly enforceSingleWriter?: boolean | undefined;
  /** Optional binary targets for crash-loop auto-rollback. */
  readonly rollbackTargets?: readonly RollbackTargetFile[] | undefined;
  /** Optional auto-updater configuration overrides. */
  readonly autoUpdate?: Partial<DaemonAutoUpdaterOptions> | undefined;
  readonly customDrivers?: readonly AgentDriver[] | undefined;
  readonly optInCatalog?: readonly OptInModuleEntry[] | undefined;
}

export interface RunningDaemon {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly registry: ModuleRegistry;
  readonly drivers: DriverRegistry;
  readonly tools: ToolRegistry;
  readonly fleet: FleetCoordinator;
  readonly pty: PtyManager;
  readonly preview: PreviewRegistry;
  readonly bootRollback: BootRollbackCoordinator;
  readonly autoUpdater: DaemonAutoUpdater;
  stop(): Promise<void>;
}

type AuthPrincipal =
  | { readonly kind: 'owner' }
  | { readonly kind: 'device'; readonly deviceId: string; readonly scopes: readonly string[]; readonly peerCeiling?: PermissionMode | undefined };

const requestPrincipalStorage = new AsyncLocalStorage<AuthPrincipal>();

interface WsData {
  principal?: AuthPrincipal | undefined;
  outbox?: WebSocketOutbox | undefined;
  handlers?: {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onClose: () => void;
  };
}

const PEER_ALLOWED_WRITE_METHODS = new Set([
  'session.create',
  'session.update',
  'session.fork',
  'session.rewind',
  'session.delete',
  'turn.send',
  'turn.cancel',
  'turn.steer',
  'queue.edit',
  'queue.delete',
  'delegate.spawn',
  'contracts.run',
]);

function authorizePrincipalRpc(principal: AuthPrincipal, method: string, riskClass: RiskClass): string | null {
  if (principal.kind === 'owner') return null;
  const scopes = new Set(principal.scopes);
  if (scopes.has('admin')) return null;
  if (riskClass === 'admin') {
    return `Paired device "${principal.deviceId}" lacks "admin" scope required for "${method}"`;
  }
  if (riskClass === 'exec') {
    if (scopes.has('exec')) return null;
    return `Paired device "${principal.deviceId}" lacks "exec" scope required for "${method}"`;
  }
  if (riskClass === 'network') {
    if (scopes.has('network')) return null;
    return `Paired device "${principal.deviceId}" lacks "network" scope required for "${method}"`;
  }
  if (riskClass === 'read') {
    if (scopes.has('session:read') || scopes.has('*')) return null;
    return `Paired device "${principal.deviceId}" lacks "session:read" scope for "${method}"`;
  }
  if (principal.peerCeiling !== undefined && !PEER_ALLOWED_WRITE_METHODS.has(method)) {
    return `Peer link "${principal.deviceId}" is restricted to session/turn/delegate write RPCs (denied "${method}")`;
  }
  if (scopes.has('session:write') || scopes.has('*')) return null;
  return `Paired device "${principal.deviceId}" lacks "session:write" scope for "${method}"`;
}

export function resolveGoodVibesNextHome(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'next');
}

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4878;
  const dataDir = options.dataDir ?? resolveGoodVibesNextHome();
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const dbPath = options.dbPath ?? join(dataDir, 'goodvibes.db');
  const token = options.token ?? randomBytes(24).toString('hex');

  sweepStaleWebSocketOutboxes();

  let homeLock: HeldHomeLock | null = null;
  if (options.enforceSingleWriter !== false && dbPath !== ':memory:') {
    homeLock = acquireHomeSingleWriterLock(dataDir);
  }

  let sinkCleanupRef: EventSink | null = null;
  let decisionLogCleanupRef: SqliteDecisionLog | null = null;
  let engineRef: SessionEngine | null = null;
  let hubCleanupRef: KernelWsHub | null = null;
  let registryCleanupRef: ModuleRegistry | null = null;
  let unsubRuntimeCleanupRef: (() => void) | null = null;
  let autoUpdaterCleanupRef: DaemonAutoUpdater | null = null;
  let serverCleanupRef: ReturnType<typeof Bun.serve<WsData>> | null = null;

  try {
  const bootRollback = new BootRollbackCoordinator({
    dataDir,
    currentVersion: DAEMON_VERSION,
    targets: resolveDefaultRollbackTargets(options),
  });
  if (dbPath !== ':memory:') {
    const bootAttempt = bootRollback.recordBootAttemptAndCheckRollback();
    if (bootAttempt.rolledBack) {
      throw new BootRollbackTriggeredError(bootAttempt);
    }
  }

  const sink = new EventSink(dbPath);
  sinkCleanupRef = sink;
  // Recover any sessions/outbox rows left stuck from an unclean prior crash
  sink.recoverInterruptedWork();

  const secrets = new EncryptedSecretsStore(dataDir);
  let activePaymentsHandle: PaymentsRuntimeHandle | null = null;
  const secretValuesProvider = (): readonly string[] => [
    ...secrets.allSecretValuesForRedaction(),
    ...(activePaymentsHandle?.redactor.allLiveSecretValues() ?? []),
  ];
  const exposure = new ExposureTracker({
    loadAll: () => sink.listExposures(),
    save: (sessionId, entry) => sink.saveExposure(sessionId, entry),
    deleteSession: (sessionId) => sink.clearSessionExposure(sessionId),
  });
  const decisionLog = new SqliteDecisionLog(join(dataDir, 'decisions.db'));
  decisionLogCleanupRef = decisionLog;

  let currentJudgmentPort: JudgmentPort | undefined;
  let currentDecisionTarget: { readonly endpoint: string; readonly model: string; readonly adapter: JudgmentAdapterKind | 'auto' } | undefined;
  const parseAdapterKind = (val: unknown): JudgmentAdapterKind | undefined =>
    val === 'system-one' || val === 'cloudflare-workers-ai' || val === 'laya' || val === 'openai-logprobs'
      ? val
      : undefined;

  // Wire System One / Jev decision model evaluator automatically when configured (supporting hosted keys,
  // keyless local/self-hosted System One & OpenAI-logprobs endpoints, stakes-tiered low/high targets,
  // ordered fallbacks, SQLite decision logging, and live secret/setting reload).
  const buildJevEvaluator = (): ReturnType<typeof createJudgmentPolicyEvaluator> | undefined => {
    currentJudgmentPort = undefined;
    currentDecisionTarget = undefined;
    const savedDecisionUrl = sink.getSetting<unknown>('decision.baseUrl', null);
    const envBaseUrl = process.env['TYPESAFE_BASE_URL']?.trim();
    const rawBaseUrl = (typeof savedDecisionUrl === 'string' && savedDecisionUrl.trim())
      ? savedDecisionUrl.trim()
      : (envBaseUrl || '');
    const apiKey = (
      secrets.get('GOODVIBES_DECISION_API_KEY')
      ?? secrets.get('TYPESAFE_API_KEY')
      ?? process.env['GOODVIBES_DECISION_API_KEY']
      ?? process.env['TYPESAFE_API_KEY']
      ?? ''
    ).trim();
    const effectiveBaseUrl = rawBaseUrl || (apiKey ? HOSTED_BASE_URL : '');
    if (!effectiveBaseUrl) return undefined;

    try {
      const safeBaseUrl = assertSafeServiceBaseUrl(effectiveBaseUrl, 'decision.baseUrl');
      const kind = endpointKind(safeBaseUrl);
      // Hosted default endpoint requires an API key; self-hosted/local endpoints may run keyless (`authentication: 'none'`)
      if (!apiKey && safeBaseUrl === HOSTED_BASE_URL) return undefined;
      const savedModel = sink.getSetting<unknown>('decision.model', null);
      const model = (typeof savedModel === 'string' && savedModel.trim())
        ? savedModel.trim()
        : (process.env['TYPESAFE_DEFAULT_MODEL']?.trim() || DEFAULT_MODEL);
      const adapter = parseAdapterKind(sink.getSetting<unknown>('decision.adapter', null));

      const rawFallbacks = sink.getSetting<unknown>('decision.fallbacks', []);
      const fallbacks: JudgmentFallback[] = [];
      if (Array.isArray(rawFallbacks)) {
        for (const item of rawFallbacks) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const fbUrlRaw = typeof rec['baseUrl'] === 'string' ? rec['baseUrl'].trim() : '';
          const fbModel = typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : DEFAULT_MODEL;
          const fbAdapter = parseAdapterKind(rec['adapter']);
          if (!fbUrlRaw) continue;
          try {
            const fbUrl = assertSafeServiceBaseUrl(fbUrlRaw, 'decision.fallbacks[].baseUrl');
            const fbKeyName = typeof rec['secretKey'] === 'string' && rec['secretKey'].trim() ? rec['secretKey'].trim() : undefined;
            const fbApiKey = fbKeyName ? (secrets.resolveRef(fbKeyName) ?? '') : (fbUrl === HOSTED_BASE_URL ? apiKey : '');
            const fbAuth: 'bearer' | 'none' = rec['authentication'] === 'none' || !fbApiKey ? 'none' : 'bearer';
            if (fbUrl === HOSTED_BASE_URL && !fbApiKey) continue;
            fallbacks.push({
              endpoint: {
                kind: endpointKind(fbUrl),
                baseURL: fbUrl,
                apiKey: fbApiKey,
                authentication: fbAuth,
                ...(fbAdapter !== undefined ? { adapter: fbAdapter } : {}),
              },
              model: fbModel,
            });
          } catch {
            // Skip invalid fallback entry without poisoning primary target
          }
        }
      }

      const decisionPolicy = sink.getSetting<string>('decision.policy', 'hybrid');
      if (decisionPolicy === 'no-decision-model') return undefined;
      const savedTimeout = sink.getSetting<unknown>('decision.timeoutMs', 30_000);
      const timeoutMs = typeof savedTimeout === 'number' && Number.isFinite(savedTimeout)
        ? Math.max(2_000, Math.min(120_000, Math.floor(savedTimeout)))
        : 30_000;
      const cfg: JudgmentConfig = {
        endpoint: {
          kind,
          baseURL: safeBaseUrl,
          apiKey,
          authentication: apiKey ? 'bearer' : 'none',
          ...(adapter !== undefined ? { adapter } : {}),
        },
        model,
        timeoutMs,
        retry: {},
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
      };
      const highPort = withDecisionLog(createSystemOnePort(cfg), decisionLog);
      currentJudgmentPort = highPort;
      currentDecisionTarget = { endpoint: safeBaseUrl, model, adapter: adapter ?? 'auto' };

      // Optional low-stakes local target for stakes-tiered routing
      let portOrTiers: JudgmentPort | StakesTieredPorts = highPort;
      const lowUrlRaw = sink.getSetting<unknown>('decision.lowStakesBaseUrl', null);
      if (typeof lowUrlRaw === 'string' && lowUrlRaw.trim()) {
        try {
          const safeLowUrl = assertSafeServiceBaseUrl(lowUrlRaw.trim(), 'decision.lowStakesBaseUrl');
          const lowModelRaw = sink.getSetting<unknown>('decision.lowStakesModel', null);
          const lowModel = typeof lowModelRaw === 'string' && lowModelRaw.trim() ? lowModelRaw.trim() : model;
          const lowAdapter = parseAdapterKind(sink.getSetting<unknown>('decision.lowStakesAdapter', null));
          const lowPort = withDecisionLog(
            createSystemOnePort({
              endpoint: {
                kind: endpointKind(safeLowUrl),
                baseURL: safeLowUrl,
                apiKey: safeLowUrl === HOSTED_BASE_URL ? apiKey : '',
                authentication: safeLowUrl === HOSTED_BASE_URL && apiKey ? 'bearer' : 'none',
                ...(lowAdapter !== undefined ? { adapter: lowAdapter } : {}),
              },
              model: lowModel,
              timeoutMs,
              retry: {},
            }),
            decisionLog,
          );
          portOrTiers = { low: lowPort, high: highPort };
        } catch {
          // Invalid low-stakes override; fall back cleanly to primary high-stakes port
        }
      }

      return createJudgmentPolicyEvaluator(portOrTiers, { timeoutMs, secretValuesProvider });
    } catch {
      // Invalid decision model config; PolicyGate fails safe to ask
      return undefined;
    }
  };
  const jevEvaluator = buildJevEvaluator();

  const rawSavedNeverRun = sink.getSetting<unknown>('permissions.neverRun', []);
  const savedNeverRun = Array.isArray(rawSavedNeverRun)
    ? rawSavedNeverRun.filter(
        (item): item is { id: string; pattern: string; label: string } =>
          Boolean(item)
          && typeof item === 'object'
          && typeof (item as Record<string, unknown>)['pattern'] === 'string'
          && ((item as Record<string, unknown>)['pattern'] as string).trim().length > 0
          && typeof (item as Record<string, unknown>)['id'] === 'string'
          && typeof (item as Record<string, unknown>)['label'] === 'string',
      )
    : [];
  const policy = new PolicyGate({
    exposure,
    jev: jevEvaluator,
    taintPort: currentJudgmentPort,
    neverRunPatterns: savedNeverRun,
    ruleStore: {
      load: () => sink.listPermissionRules(),
      save: (rule) => sink.savePermissionRule(rule),
      revoke: (id) => sink.revokePermissionRule(id),
    },
  });
  const engine = new SessionEngine(sink, policy);
  engineRef = engine;
  engine.setSecretValuesProvider(secretValuesProvider);
  engine.setJudgmentPortProvider(() => currentJudgmentPort);
  engine.setApprovalTruthCallback(({ decisionId, approved }) => {
    if (!decisionId) return;
    decisionLog.attach(decisionId, {
      kind: 'action',
      action: approved ? 'owner:approved' : 'owner:denied',
    });
  });
  const tools = new ToolRegistry();
  const registry = new ModuleRegistry(sink, {
    hasTool: (name) => tools.get(name) !== undefined,
    registerTool: (tool) => tools.registerModuleTool(tool),
    unregisterTool: (name) => { tools.unregister(name); },
  });
  registryCleanupRef = registry;

  // Live handles to enabled opt-in services (always null when disabled; zero eager state!)
  let hooksEngine: HookChainEngine | null = null;
  let contractsEngine: ContractEngine | null = null;
  let memoryHandle: MemoryModuleHandle | null = null;
  let knowledgeStore: KnowledgeGraphStore | null = null;
  const turnInjectionHistory = new TurnInjectionHistory();
  let observeService: ObserveService | null = null;
  let remoteAccessService: RemoteAccessService | null = null;
  let peerLinksStore: PeerLinkStore | null = null;
  let triggersEngine: TriggerEngine | null = null;
  let ciWatchService: CiWatchService | null = null;
  let watchersRegistry: WatcherRegistry | null = null;
  let ownerProfileStore: OwnerProfileStore | null = null;
  let powerManager: PowerManager | null = null;
  let activeTurnCount = 0;

  const resolveSessionCwd = (sessionId: string): string | undefined => {
    const sess = sink.getSession(sessionId);
    if (!sess) return undefined;
    const proj = sink.listProjects().find((p) => p.id === sess.projectId);
    return sess.worktreePath ?? proj?.path;
  };

  // Wire SessionEngine lifecycle hooks to live `mod-hooks` (async pattern, command, HTTP, and prompt runners)
  engine.setLifecycleHooks({
    onPreTurn: async (hctx) => {
      if (!hooksEngine) return { allow: true };
      const res = await hooksEngine.dispatchAsync('pre-turn', 'turn', {
        cwd: hctx.cwd,
        sessionId: hctx.sessionId,
        summary: hctx.prompt.slice(0, 200),
        eventPath: 'pre:turn:start',
      });
      return { allow: res.allowed, ...(res.reason ? { reason: res.reason } : {}) };
    },
    onPostTurn: async (hctx) => {
      await hooksEngine?.dispatchAsync('post-turn', hctx.status, {
        cwd: resolveSessionCwd(hctx.sessionId),
        sessionId: hctx.sessionId,
        summary: hctx.content.slice(0, 200),
        eventPath: `post:turn:${hctx.status}`,
      });
      if (memoryHandle) {
        if (hctx.status === 'completed') {
          void memoryHandle.usageTracker.onTurnCompleted(hctx.turnId, hctx.content).catch(() => {});
        } else {
          memoryHandle.usageTracker.onTurnAborted(hctx.turnId);
        }
      }
      if (contractsEngine) {
        contractsEngine.updateAttemptBySession(hctx.sessionId, {
          summary: hctx.content.slice(0, 600) || `Turn ${hctx.status}`,
          answer: hctx.content,
          // Never auto-mark 'passed' just because generation ended; verification/judging sets 'passed'
          verificationStatus: hctx.status === 'completed' ? 'pending' : 'failed',
        });
      }
    },
    onPreTool: async (hctx) => {
      if (!hooksEngine) return { allow: true };
      const toolDef = tools.get(hctx.toolName);
      const res = await hooksEngine.dispatchAsync('pre-tool', hctx.toolName, {
        cwd: hctx.workspaceRoot,
        sessionId: hctx.sessionId,
        summary: hctx.summary,
        ...(toolDef?.riskClass ? { effectClass: toolDef.riskClass } : {}),
        eventPath: `pre:tool:${hctx.toolName}`,
      });
      return { allow: res.allowed, ...(res.reason ? { reason: res.reason } : {}) };
    },
    onPostTool: async (hctx) => {
      const cwd = resolveSessionCwd(hctx.sessionId);
      const effectiveDetail = hctx.callDetail ?? hctx.detail;
      const toolDef = tools.get(hctx.toolName);
      await hooksEngine?.dispatchAsync('post-tool', hctx.toolName, {
        cwd,
        sessionId: hctx.sessionId,
        summary: effectiveDetail,
        ...(toolDef?.riskClass ? { effectClass: toolDef.riskClass } : {}),
        eventPath: `post:tool:${hctx.toolName}`,
      });
      if (
        hctx.status === 'done'
        && cwd
        && (hctx.toolName === 'write' || hctx.toolName === 'edit' || hctx.toolName === 'multi_edit' || hctx.toolName === 'undo_edit')
        && effectiveDetail
      ) {
        codeIndexSchedulers.get(resolve(cwd))?.notifyToolWrite({ path: effectiveDetail });
        watchersRegistry?.noteOwnWrite(resolve(cwd, effectiveDetail));
      }
      if (hctx.status === 'done' && cwd && hctx.toolName === 'exec' && hctx.callDetail && ciWatchService) {
        void ciWatchService.autoMintFromCommand(hctx.callDetail, cwd).catch(() => {});
      }
      if (observeService) {
        const now = Date.now();
        observeService.recordSpan({
          name: `tool.${hctx.toolName}`,
          kind: 'tool',
          startTimeMs: hctx.startedAt ?? now,
          endTimeMs: now,
          status: hctx.status === 'done' ? 'ok' : 'error',
          attributes: {
            'session.id': hctx.sessionId,
            'tool.name': hctx.toolName,
            'duration.ms': Math.max(0, now - (hctx.startedAt ?? now)),
          },
        });
      }
    },
  });

  // Live MCP client manager + SQLite persistence (`mcp_servers`; headers/env stored encrypted in EncryptedSecretsStore)
  sink.db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      transport TEXT NOT NULL,
      command_json TEXT,
      url TEXT,
      cwd TEXT NOT NULL,
      use_bubblewrap INTEGER NOT NULL DEFAULT 1,
      boundary TEXT,
      isolate_network INTEGER NOT NULL DEFAULT 0,
      expected_digest TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  const mcpCols = new Set(
    sink.db.query<{ name: string }, []>('PRAGMA table_info(mcp_servers)').all().map((c) => c.name),
  );
  if (!mcpCols.has('boundary')) sink.db.exec('ALTER TABLE mcp_servers ADD COLUMN boundary TEXT');
  if (!mcpCols.has('isolate_network')) sink.db.exec('ALTER TABLE mcp_servers ADD COLUMN isolate_network INTEGER NOT NULL DEFAULT 0');
  const mcpClients = new Map<string, { readonly client: McpStdioPluginClient | McpHttpClient; readonly toolNames: string[] }>();
  const mcpPinStore = dbPath !== ':memory:' ? new McpToolPinStore(join(dataDir, 'mcp-tool-pins.json')) : undefined;
  const mcpElicitationHandler = createMcpAutonomousElicitationHandler({
    getPermissionMode: () => sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
  });

  const connectAndPersistMcpServer = async (cfg: {
    readonly id: string;
    readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
    readonly command?: readonly string[] | undefined;
    readonly url?: string | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly env?: Record<string, string> | undefined;
    readonly cwd?: string | undefined;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly expectedToolsDigest?: string | undefined;
    readonly persist?: boolean | undefined;
  }): Promise<{ readonly id: string; readonly toolNames: string[]; readonly digest: string | undefined }> => {
    if (mcpClients.has(cfg.id)) throw new Error(`MCP server already connected: ${cfg.id}`);
    const safeCwd = cfg.cwd ? validateWorkspacePath(cfg.cwd) : process.cwd();
    const transport: 'stdio' | 'http' | 'sse' =
      cfg.transport === 'sse' ? 'sse' : cfg.url || cfg.transport === 'http' ? 'http' : 'stdio';
    const oauthKeySuffix = mcpOAuthSecretKey(cfg.id).slice('GOODVIBES_MCP_OAUTH_'.length);
    const savedOAuthRaw = secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
    let savedOAuthToken: McpOAuthTokenRecord | undefined;
    if (savedOAuthRaw) {
      try {
        savedOAuthToken = JSON.parse(savedOAuthRaw) as McpOAuthTokenRecord;
      } catch {
        // ignore corrupt saved token
      }
    }
    const client = transport === 'http' || transport === 'sse'
      ? new McpHttpClient({
          id: cfg.id,
          transport,
          url: cfg.url,
          headers: cfg.headers,
          cwd: safeCwd,
          expectedToolsDigest: cfg.expectedToolsDigest,
          pinStore: mcpPinStore,
          onElicitation: mcpElicitationHandler,
          oauthToken: savedOAuthToken,
          onOAuthTokenRefreshed: (refreshed) => {
            secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, JSON.stringify(refreshed), 'daemon-needed');
          },
          oauthOptions: dbPath !== ':memory:' ? { lockDir: join(dataDir, 'locks') } : undefined,
        })
      : new McpStdioPluginClient({
          id: cfg.id,
          transport: 'stdio',
          command: cfg.command,
          env: cfg.env,
          cwd: safeCwd,
          useBubblewrap: cfg.useBubblewrap ?? true,
          boundary: cfg.boundary,
          isolateNetwork: cfg.isolateNetwork,
          expectedToolsDigest: cfg.expectedToolsDigest,
          pinStore: mcpPinStore,
          onElicitation: mcpElicitationHandler,
        });
    try {
      await client.start();
      const discovered = await client.listTools();
      const toolNames: string[] = [];
      for (const tool of discovered) {
        tools.register(tool);
        toolNames.push(tool.name);
      }
      mcpClients.set(cfg.id, { client, toolNames });
      if (cfg.persist !== false) {
        // Store sensitive MCP headers & env in AES-256-GCM EncryptedSecretsStore (never plaintext SQLite)
        if (cfg.headers && Object.keys(cfg.headers).length > 0) {
          secrets.set(`mcp.${cfg.id}.headers`, JSON.stringify(cfg.headers), 'daemon-needed');
        } else {
          secrets.delete(`mcp.${cfg.id}.headers`);
        }
        if (cfg.env && Object.keys(cfg.env).length > 0) {
          secrets.set(`mcp.${cfg.id}.env`, JSON.stringify(cfg.env), 'daemon-needed');
        } else {
          secrets.delete(`mcp.${cfg.id}.env`);
        }
        sink.db.query(`
          INSERT OR REPLACE INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          cfg.id,
          transport,
          cfg.command ? JSON.stringify(cfg.command) : null,
          cfg.url ?? null,
          safeCwd,
          cfg.useBubblewrap === false ? 0 : 1,
          cfg.boundary ?? null,
          cfg.isolateNetwork ? 1 : 0,
          client.getToolsDigest() ?? cfg.expectedToolsDigest ?? null,
          Date.now(),
        );
      }
      return { id: cfg.id, toolNames, digest: client.getToolsDigest() };
    } catch (err) {
      await client.stop().catch(() => {});
      throw err;
    }
  };

  let nativeDriver: NativeAgentDriver | undefined;
  let claudeDriver: ClaudeCodeAgentDriver | undefined;
  const drivers = new DriverRegistry();
  if (options.customDrivers && options.customDrivers.length > 0) {
    for (const d of options.customDrivers) drivers.register(d);
  } else {
    nativeDriver = new NativeAgentDriver({
      tools,
      exposure,
      taintLedger: policy.taintLedger,
      judgmentPort: () => currentJudgmentPort,
      secretResolver: (k) => secrets.resolveRef(k),
      secretWriter: (k, v) => secrets.set(k, v),
      secretValuesProvider,
      customProvidersPath: join(dataDir, 'providers.json'),
      compactionSnapshotDir: dbPath !== ':memory:' ? join(dataDir, 'compaction-snapshots') : undefined,
      contextWindowOverridesPath: dbPath !== ':memory:' ? join(dataDir, 'context-window-overrides.json') : undefined,
      fallbackModels: () => {
        const raw = sink.getSetting<unknown>('model.fallbackChain', []);
        return Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [];
      },
    });
    claudeDriver = new ClaudeCodeAgentDriver({ stateDir: dataDir });
    drivers.register(nativeDriver);
    drivers.register(claudeDriver);
    drivers.register(new CodexAgentDriver());
    drivers.register(new OpenCodeAgentDriver());
    drivers.register(new MuseAgentDriver());
    drivers.register(new AcpAgentDriver());
    drivers.register(new AntigravityAgentDriver({ baseHome: dataDir }));
  }

  const harnessProviderService = new HarnessProviderService((id) => drivers.get(id));

  // Probe driver availability cleanly (never spawns live Antigravity!)
  sink.setDriverStatuses(await drivers.probeAll());

  const fleet = new FleetCoordinator(sink, (node) => {
    if (node.sessionId) engine.cancelTurn(node.sessionId);
  });
  const pty = new PtyManager((ev) => { sink.commit([{ event: ev }]); }, secretValuesProvider);
  const preview = new PreviewRegistry((ev) => { sink.commit([{ event: ev }]); });
  const github = new GitHubForgeService({ secretResolver: (k) => secrets.resolveRef(k) });

  // Track active driver sessions, delegation recursion depth, and delegated/trigger child sessions
  const activeDriverSessions = new Map<string, { session: DriverSession; model?: string | undefined }>();
  const delegatedChildSessions = new Set<string>();
  const delegationDepth = new Map<string, number>();
  const triggerOriginSessions = new Set<string>();
  const MAX_DELEGATE_DEPTH = 3;
  const MAX_CONCURRENT_SUBAGENTS = 8;

  const narrowSessionCeiling = (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: {
      readonly permissionMode?: PermissionMode | undefined;
      readonly turnInputParty?: { readonly party: 'owner' | 'other'; readonly who?: string | undefined } | undefined;
      readonly reasoningEffort?: ReasoningEffort | undefined;
      readonly systemPrompt?: string | undefined;
    },
  ): void => {
    const caller = requestPrincipalStorage.getStore();
    const peerCeiling = caller?.kind === 'device' ? caller.peerCeiling : undefined;
    const existing = engine.getSessionOverrides(sessionId);
    const sourceOverride = sourceSessionId ? engine.getSessionOverrides(sourceSessionId) : undefined;
    const hostMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const hasCeiling = Boolean(
      peerCeiling || existing?.permissionMode || sourceOverride?.permissionMode || extraOverrides?.permissionMode,
    );
    let narrowedPermission: PermissionMode | undefined;
    if (hasCeiling) {
      narrowedPermission = hostMode;
      if (existing?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, existing.permissionMode);
      if (sourceOverride?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, sourceOverride.permissionMode);
      if (peerCeiling) narrowedPermission = intersectModeCeiling(narrowedPermission, peerCeiling);
      if (extraOverrides?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, extraOverrides.permissionMode);
    }
    const mergedParty =
      existing?.turnInputParty?.party === 'other'
        ? existing.turnInputParty
        : sourceOverride?.turnInputParty?.party === 'other'
          ? sourceOverride.turnInputParty
          : extraOverrides?.turnInputParty ?? existing?.turnInputParty ?? sourceOverride?.turnInputParty;
    const mergedReasoning = extraOverrides?.reasoningEffort ?? existing?.reasoningEffort ?? sourceOverride?.reasoningEffort;
    const mergedPrompt = extraOverrides?.systemPrompt ?? existing?.systemPrompt ?? sourceOverride?.systemPrompt;
    if (
      narrowedPermission !== undefined
      || mergedParty !== undefined
      || mergedReasoning !== undefined
      || mergedPrompt !== undefined
    ) {
      engine.setSessionOverrides(sessionId, {
        ...(narrowedPermission !== undefined ? { permissionMode: narrowedPermission } : {}),
        ...(mergedParty !== undefined ? { turnInputParty: mergedParty } : {}),
        ...(mergedReasoning !== undefined ? { reasoningEffort: mergedReasoning } : {}),
        ...(mergedPrompt !== undefined ? { systemPrompt: mergedPrompt } : {}),
      });
    }
  };

  // Unified subagent delegation helper shared by the `delegate` tool and `delegate.spawn` RPC
  const spawnDelegatedSession = (req: {
    readonly projectId?: string | undefined;
    readonly parentSessionId?: string | undefined;
    readonly title: string;
    readonly prompt: string;
    readonly driverId?: string | undefined;
    readonly model?: string | undefined;
  }): { readonly sessionId: string; readonly turnId?: string | undefined; readonly status: string; readonly summary: string } => {
    const parentDepth = req.parentSessionId ? (delegationDepth.get(req.parentSessionId) ?? 0) : 0;
    if (parentDepth >= MAX_DELEGATE_DEPTH) {
      throw new Error(`Delegation depth limit (${MAX_DELEGATE_DEPTH}) reached; cannot spawn nested subagent`);
    }
    if (delegatedChildSessions.size >= MAX_CONCURRENT_SUBAGENTS) {
      throw new Error(`Maximum concurrent subagents (${MAX_CONCURRENT_SUBAGENTS}) reached; wait for an active subagent to finish`);
    }
    const parent = req.parentSessionId ? sink.getSession(req.parentSessionId) : undefined;
    const projectId = req.projectId ?? parent?.projectId ?? sink.listProjects()[0]?.id;
    if (!projectId) throw new Error('No project available for subagent delegation');
    const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
    if (parsedDriver && !parsedDriver.success) {
      throw new Error(`Invalid driverId for delegate: "${req.driverId}"`);
    }
    if (parsedDriver?.data === 'antigravity') {
      throw new Error('Antigravity driver is paused for live execution pending ToS/AUP clarification');
    }
    const child = engine.createSession({
      projectId,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
      title: req.title,
      ...(parsedDriver?.data ? { driverId: parsedDriver.data } : {}),
      ...(req.model ? { model: req.model } : {}),
    });
    if (req.parentSessionId) {
      exposure.inherit(req.parentSessionId, child.id);
      policy.taintLedger.inherit(req.parentSessionId, child.id);
      if (triggerOriginSessions.has(req.parentSessionId)) {
        triggerOriginSessions.add(child.id);
      }
    }
    narrowSessionCeiling(child.id, req.parentSessionId);
    delegatedChildSessions.add(child.id);
    delegationDepth.set(child.id, parentDepth + 1);
    fleet.upsertNode({
      id: `sub_${child.id}`,
      ...(req.parentSessionId ? { parentId: `session:${req.parentSessionId}` } : {}),
      sessionId: child.id,
      kind: 'subagent',
      driverId: child.driverId,
      label: req.title,
      status: 'running',
      isBackgroundService: false,
    });
    const sent = engine.sendMessage(child.id, req.prompt, { explicitOwnerTurn: false });
    return { sessionId: child.id, turnId: sent.turnId, status: 'running', summary: req.title };
  };

  // Register built-in core tools with live secretResolver + bounded `delegate` & `delegate_wait` subagent tools
  tools.registerAll(createBuiltinCoreTools({
    secretResolver: (k) => secrets.resolveRef(k),
    onDelegate: async (req) => spawnDelegatedSession(req),
    onDelegateWait: async (req) => {
      const child = sink.getSession(req.childSessionId);
      if (!child) throw new Error(`Unknown child session: ${req.childSessionId}`);
      // Security invariant: only allow waiting on sessions descended from the calling parent session
      let isDescendant = false;
      let cursor: typeof child | undefined = child;
      for (let depth = 0; depth < 16 && cursor?.parentSessionId; depth += 1) {
        if (cursor.parentSessionId === req.parentSessionId) {
          isDescendant = true;
          break;
        }
        cursor = sink.getSession(cursor.parentSessionId);
      }
      if (!isDescendant) {
        throw new Error(`Session "${req.childSessionId}" is not a delegated child of "${req.parentSessionId}"`);
      }
      const capDelegateOutput = (raw: string): string => {
        if (raw.length <= 32 * 1024) return raw;
        const head = raw.slice(0, 18 * 1024);
        const tail = raw.slice(raw.length - 12 * 1024);
        return `${head}\n\n... [${raw.length - 30 * 1024} chars omitted] ...\n\n${tail}`;
      };
      const readLastAssistant = (): { readonly content: string; readonly status: 'completed' | 'failed' | 'cancelled' } => {
        exposure.inherit(child.id, req.parentSessionId);
        policy.taintLedger.inherit(child.id, req.parentSessionId);
        const msgs = sink.listMessages(req.childSessionId);
        const last = msgs.findLast((m) => m.role === 'assistant');
        const status: 'completed' | 'failed' | 'cancelled' =
          last?.deliveryState === 'failed'
            ? 'failed'
            : last?.deliveryState === 'cancelled'
              ? 'cancelled'
              : 'completed';
        return { content: capDelegateOutput(last?.content ?? ''), status };
      };
      if (child.status === 'idle' && !child.activeTurnId) {
        const last = readLastAssistant();
        return { sessionId: child.id, status: last.status, content: last.content };
      }
      if (req.signal?.aborted) {
        return { sessionId: child.id, status: 'cancelled', content: readLastAssistant().content };
      }
      const timeoutMs = Math.max(1_000, Math.min(600_000, req.timeoutMs ?? 120_000));
      return new Promise((resolveWait) => {
        let settled = false;
        const finish = (res: { sessionId: string; status: string; content: string }): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsub();
          req.signal?.removeEventListener('abort', onAbort);
          exposure.inherit(child.id, req.parentSessionId);
          policy.taintLedger.inherit(child.id, req.parentSessionId);
          resolveWait({ ...res, content: capDelegateOutput(res.content) });
        };
        const onAbort = (): void => {
          finish({ sessionId: child.id, status: 'cancelled', content: readLastAssistant().content });
        };
        const timer = setTimeout(() => {
          finish({ sessionId: child.id, status: 'timeout', content: readLastAssistant().content });
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        const unsub = sink.subscribe((env) => {
          if (env.sessionId !== child.id) return;
          if (env.event.type === 'turn.completed') {
            finish({ sessionId: child.id, status: 'completed', content: env.event.content });
          } else if (env.event.type === 'turn.failed') {
            finish({ sessionId: child.id, status: 'failed', content: env.event.error });
          } else if (env.event.type === 'turn.cancelled') {
            finish({ sessionId: child.id, status: 'cancelled', content: env.event.partialContent });
          }
        });
        req.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
  }));

  // Workspace-isolated lazy semantic code index stores + debounced incremental reindex schedulers
  const codeIndexStores = new Map<string, CodeIndexStore>();
  const codeIndexSchedulers = new Map<string, CodeIndexReindexScheduler>();
  const getCodeIndexForWorkspace = (workspaceRoot: string): CodeIndexStore => {
    const key = resolve(workspaceRoot);
    let store = codeIndexStores.get(key);
    if (!store) {
      const slug = createHash('sha256').update(key).digest('hex').slice(0, 16);
      const indexDbPath = dbPath === ':memory:' ? ':memory:' : join(dataDir, 'code-indexes', `${slug}.sqlite`);
      store = new CodeIndexStore({ workspaceRoot: key, dbPath: indexDbPath });
      codeIndexStores.set(key, store);
      codeIndexSchedulers.set(key, new CodeIndexReindexScheduler(store));
    }
    return store;
  };
  tools.registerAll(createCodebaseTools(getCodeIndexForWorkspace));

  // QuickJS-WASM codemode tools routed through full `engine.gateToolAction` (hooks, turnInputParty, goodvibesHomes, PolicyGate)
  // with local secret redaction BEFORE sub-tool outputs enter the QuickJS guest VM.
  tools.registerAll(
    createCodemodeTools({
      registry: tools,
      invokeTool: async (toolName, args, ctx) => {
        const tool = tools.get(toolName);
        if (!tool) throw new Error(`Unknown tool "${toolName}"`);
        const repaired = await tools.prepareArguments(toolName, args, { judgmentPort: ctx.judgmentPort });
        const parsed = tool.inputSchema.parse(repaired.args);
        const desc = tool.describeActivity(parsed);
        const sess = sink.getSession(ctx.sessionId);
        const gate = await engine.gateToolAction({
          sessionId: ctx.sessionId,
          turnId: sess?.activeTurnId ?? 'codemode',
          callId: `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          workspaceRoot: ctx.workspaceRoot,
          toolName: tool.name,
          riskClass: tool.riskClass,
          summary: desc.label,
          ...(desc.command !== undefined ? { command: desc.command } : {}),
          ...(desc.targetPaths !== undefined ? { targetPaths: desc.targetPaths } : {}),
          rawInput: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined,
          goodvibesHomes: [dataDir],
          autonomous: triggerOriginSessions.has(ctx.sessionId),
          signal: ctx.signal,
        });
        if (!gate.allowed) {
          throw new Error(`Codemode sub-tool "${tool.name}" blocked by policy: ${gate.reason}`);
        }
        const out = await tool.execute(parsed, ctx);
        const extraSecrets = ctx.secretValuesProvider?.();
        if (!out.ok) {
          throw new Error(redactLocalText(out.error || out.output || `Tool "${tool.name}" failed`, extraSecrets));
        }
        if (tool.name === 'write' || tool.name === 'edit' || tool.name === 'multi_edit') {
          codeIndexSchedulers.get(resolve(ctx.workspaceRoot))?.notifyToolWrite(parsed);
        }
        return redactLocalText(out.output, extraSecrets);
      },
    }),
  );

  // Register always-on daemon heartbeat as a background service (hidden in Fleet by default!)
  fleet.upsertNode({
    id: 'svc_daemon_heartbeat',
    label: 'Daemon heartbeat',
    kind: 'background-service',
    driverId: 'native',
    status: 'idle',
    isBackgroundService: true,
  });

  const buildSystemPromptForSession = (cwd: string, sessionId?: string): string => {
    const parts: string[] = [
      [
        `You are GoodVibes, an autonomous coding and operations assistant running on ${process.platform}/${process.arch}.`,
        `Workspace root: ${cwd}`,
        'Tool guidance: inspect files with `read` (use startLine/endLine for large files) or `grep`/`glob` before editing; prefer targeted `edit`/`multi_edit` over full rewrites; verify changes with `exec` tests/builds; use `delegate` + `delegate_wait` for parallel sub-tasks.',
      ].join('\n'),
    ];
    if (ownerProfileStore) {
      const disclosure = sessionId && exposure.isExposed(sessionId) ? 'closed' : 'open';
      const ownerBlock = ownerProfileStore.buildOwnerContextBlock({ disclosure });
      if (ownerBlock.trim()) {
        parts.push(ownerBlock.trim());
      }
    }
    const profileMd = sink.getSetting<string | null>('owner.profileMarkdown', null);
    if (profileMd && profileMd.trim()) {
      parts.push(profileMd.trim().slice(0, 2000));
    }
    return parts.join('\n\n');
  };

  /**
   * Run provenance-tagged, token-budgeted recall on EVERY turn (1..N) so follow-up turns
   * receive fresh query-relevant memories/knowledge, track usage per session, and record taint.
   */
  const buildTurnRecallBlock = async (turnCtx: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly projectId?: string | undefined;
    readonly queryHint: string;
  }): Promise<string> => {
    if (turnCtx.queryHint.trim().length < 3 || (!memoryHandle && !knowledgeStore)) return '';
    try {
      const injected = await buildTurnKnowledgeInjection({
        sessionId: turnCtx.sessionId,
        turnId: turnCtx.turnId,
        query: turnCtx.queryHint,
        projectId: turnCtx.projectId,
        searchMemories: memoryHandle
          ? async (q, opts) => {
              const hits = await memoryHandle!.store.hybridSearch(q, {
                scope: opts.scope,
                scopeId: opts.scopeId,
                limit: opts.limit,
              });
              return hits.map((h) => ({ record: h.record, score: h.score }));
            }
          : undefined,
        knowledgeStore,
        judgmentPort: currentJudgmentPort,
        history: turnInjectionHistory,
      });
      if (memoryHandle && injected.record.memoryIds.length > 0) {
        memoryHandle.usageTracker.onComposed(turnCtx.turnId, injected.record.memoryIds, Date.now(), turnCtx.sessionId);
      }
      for (const origin of injected.record.untrustedOrigins) {
        exposure.record(turnCtx.sessionId, 'mcp', origin);
        policy.taintLedger.recordRead(turnCtx.sessionId, 'mcp', origin, injected.promptBlock.slice(0, 500));
      }
      return injected.promptBlock;
    } catch {
      return '';
    }
  };

  const collectDriverMcpSpecs = (): DriverMcpServerSpec[] => {
    const out: DriverMcpServerSpec[] = [];
    for (const [id, entry] of mcpClients.entries()) {
      const c = entry.client.config;
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.env ?? {})) {
        if (v !== undefined) cleanEnv[k] = v;
      }
      out.push({
        id,
        ...(c.command ? { command: c.command } : {}),
        ...(c.url ? { url: c.url } : {}),
        ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
      });
    }
    return out;
  };

  // Wire SessionEngine's TurnExecutor to the unified AgentDriver pipeline
  engine.setTurnExecutor(async (ctx) => {
    activeTurnCount += 1;
    if (activeTurnCount === 1 && powerManager) {
      try { powerManager.acquire(`Active turn: ${ctx.session.title}`, 'daemon:turns'); } catch { /* ignore */ }
    }
    let resolvedDriverId: DriverId = ctx.session.driverId;
    let latestUsage: DriverTurnUsage | undefined;
    try {
      const project = sink.listProjects().find((p) => p.id === ctx.session.projectId);
      const cwd = ctx.session.worktreePath ?? project?.path ?? process.cwd();
      const providerDrivers = sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
      const defaultDriver = sink.getSetting<DriverId>('drivers.default', 'native');
      const driver = drivers.resolveForTurn({
        sessionDriverId: ctx.session.driverId,
        model: ctx.session.model,
        defaultDriver,
        providerDrivers,
      });
      resolvedDriverId = driver.id;
      if (driver.id === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
        throw new Error(ANTIGRAVITY_TESTING_NOTE);
      }

      // Conversation-level untrusted exposure stays sticky while untrusted content remains
      // in transcript (persisted across daemon restarts); owners explicitly clear via `exposure.clear`.

      // Automatic hidden-ref git checkpoint anchored to this turn (best-effort when cwd is a git repo)
      if (existsSync(join(cwd, '.git'))) {
        try {
          const turnNum = sink.listCheckpoints(ctx.session.id).length + 1;
          const cp = await createHiddenCheckpoint({
            cwd,
            sessionId: ctx.session.id,
            turnNumber: turnNum,
            turnId: ctx.turnId,
          });
          sink.commit([{ event: { type: 'checkpoint.created', checkpoint: cp }, sessionId: ctx.session.id }]);
        } catch {
          // Non-fatal if git repo is empty or unavailable
        }
      }

      const sessionOv = engine.getSessionOverrides(ctx.session.id);
      const reasoningEffort = (sessionOv?.reasoningEffort as ReasoningEffort | undefined)
        ?? sink.getSetting<ReasoningEffort | undefined>('model.reasoningEffort', undefined);
      let cached = activeDriverSessions.get(ctx.session.id);
      if (!cached || cached.session.driverId !== driver.id) {
        if (cached) await cached.session.stop().catch(() => {});
        // Carry prior conversation history on driver switch or daemon restart, excluding the current turn's messages
        const priorMessages = sink
          .listMessages(ctx.session.id)
          .filter((m) => m.id !== ctx.assistantMessageId && m.id !== ctx.userMessageId && m.content.trim().length > 0)
          .slice(-40)
          .map((m) => ({ role: m.role, content: m.content }));
        const baseSystemPrompt = buildSystemPromptForSession(cwd, ctx.session.id);
        const systemPrompt = [baseSystemPrompt, sessionOv?.systemPrompt].filter((s): s is string => Boolean(s && s.trim())).join('\n\n') || undefined;
        const effectivePermMode = sessionOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
        const mcpServers = collectDriverMcpSpecs();
        const started = await driver.startSession({
          sessionId: ctx.session.id,
          cwd,
          model: ctx.session.model,
          permissionMode: effectivePermMode,
          ...(sessionOv?.turnInputParty ? { turnInputParty: sessionOv.turnInputParty } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(systemPrompt ? { systemPrompt } : {}),
          ...(mcpServers.length > 0 ? { mcpServers } : {}),
          ...(priorMessages.length > 0 ? { history: priorMessages } : {}),
        });
        cached = { session: started, model: ctx.session.model };
        activeDriverSessions.set(ctx.session.id, cached);
      } else if (ctx.session.model && ctx.session.model !== cached.model) {
        await cached.session.setModel?.(ctx.session.model);
        cached.model = ctx.session.model;
      }
      const dSession = cached.session;

      // Show external harness as active in Fleet while running (keyed per turn so next queued turn is never overwritten)
      const fleetNodeId = `turn_${ctx.turnId}`;
      if (driver.id !== 'native') {
        fleet.upsertNode({
          id: fleetNodeId,
          sessionId: ctx.session.id,
          label: `${driver.displayName}: ${ctx.session.title}`,
          kind: 'external-harness',
          driverId: driver.id,
          status: 'running',
          isBackgroundService: false,
        });
      }

      const emitUsageIfChanged = (u: DriverTurnUsage): void => {
        if (
          latestUsage
          && latestUsage.inputTokens === u.inputTokens
          && latestUsage.outputTokens === u.outputTokens
          && latestUsage.cacheReadTokens === u.cacheReadTokens
          && latestUsage.costUsd === u.costUsd
        ) {
          return;
        }
        latestUsage = u;
        engine.emitUsage(ctx.session.id, ctx.turnId, {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
          ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}),
          model: ctx.session.model ?? driver.id,
        });
      };

      try {
        const isAutonomousSession = delegatedChildSessions.has(ctx.session.id) || triggerOriginSessions.has(ctx.session.id);
        const evaluateTurnApproval = async (req: Parameters<NonNullable<Parameters<DriverSession['sendTurn']>[1]['onApprovalDetailed']>>[0]) => {
          const unverifiable = req.unverifiableReason ?? detectUnverifiableCommand(req);
          const decision = await engine.gateToolAction({
            sessionId: ctx.session.id,
            turnId: ctx.turnId,
            callId: req.callId,
            toolName: req.toolName,
            riskClass: req.riskClass,
            summary: req.summary,
            workspaceRoot: cwd,
            command: req.command,
            targetPaths: req.targetPaths,
            rawInput: req.rawInput,
            rawCommandUnverifiable: unverifiable,
            goodvibesHomes: [dataDir],
            autonomous: isAutonomousSession,
            signal: ctx.signal,
          });
          return { approved: decision.allowed, scope: decision.scope };
        };
        const turnRecallBlock = await buildTurnRecallBlock({
          sessionId: ctx.session.id,
          turnId: ctx.turnId,
          projectId: ctx.session.projectId,
          queryHint: ctx.prompt,
        });
        const turnPrompt = turnRecallBlock
          ? `[Turn Recall — Memory & Knowledge]\n${turnRecallBlock}\n\n[User Request]\n${ctx.prompt}`
          : ctx.prompt;
        const result = await dSession.sendTurn(
          turnPrompt,
          {
            ...(ctx.attachments && ctx.attachments.length > 0 ? { attachments: ctx.attachments } : {}),
            onDelta: (delta) => engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta),
            onThinkingDelta: (delta) => engine.emitThinkingDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta),
            onUsage: (u) => {
              emitUsageIfChanged(u);
            },
            onUsageLimitsUpdate: (limits) => {
              harnessProviderService.ingestLiveUsage(driver.id, limits);
            },
            onToolCall: (tool) => engine.emitToolCall(ctx.session.id, ctx.turnId, tool),
            onToolResult: (callId, status, detail, error) =>
              engine.emitToolResult(ctx.session.id, ctx.turnId, callId, status, detail, error),
            onApproval: async (req) => (await evaluateTurnApproval(req)).approved,
            onApprovalDetailed: evaluateTurnApproval,
          },
          ctx.signal,
        );
        if (result.usage) {
          emitUsageIfChanged(result.usage);
        }
        if (driver.id !== 'native') fleet.finishNode(fleetNodeId);
        if (result.cancelled || ctx.signal.aborted) {
          engine.settleTurnCancelled(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
        } else {
          engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
        }
      } catch (err) {
        if (driver.id !== 'native') fleet.finishNode(fleetNodeId);
        const message = err instanceof Error ? err.message : String(err);
        engine.settleTurnFailed(ctx.session.id, ctx.turnId, ctx.assistantMessageId, message);
      }
    } finally {
      if (latestUsage && (latestUsage.inputTokens > 0 || latestUsage.outputTokens > 0)) {
        try {
          observeService?.recordUsage({
            sessionId: ctx.session.id,
            driverId: resolvedDriverId,
            model: ctx.session.model ?? resolvedDriverId,
            inputTokens: latestUsage.inputTokens,
            outputTokens: latestUsage.outputTokens,
            ...(latestUsage.cacheReadTokens !== undefined ? { cacheReadTokens: latestUsage.cacheReadTokens } : {}),
            ...(latestUsage.costUsd !== undefined ? { costUsd: latestUsage.costUsd } : {}),
          });
        } catch { /* ignore ledger write failure */ }
      }
      activeTurnCount = Math.max(0, activeTurnCount - 1);
      if (activeTurnCount === 0 && powerManager) {
        try { powerManager.release('daemon:turns'); } catch { /* ignore */ }
      }
      if (delegatedChildSessions.has(ctx.session.id)) {
        fleet.finishNode(`sub_${ctx.session.id}`);
        delegatedChildSessions.delete(ctx.session.id);
      }
    }
  });

  // Subscribe to EventSink for live `mod-triggers` evaluation, `mod-remote-access` push alerts, and session cleanup
  const unsubRuntimeEvents = sink.subscribe((env) => {
    const ev = env.event;
    if (ev.type === 'session.deleted') {
      triggerOriginSessions.delete(ev.sessionId);
      delegationDepth.delete(ev.sessionId);
      turnInjectionHistory.deleteSession(ev.sessionId);
      if (delegatedChildSessions.has(ev.sessionId)) {
        fleet.finishNode(`sub_${ev.sessionId}`);
        delegatedChildSessions.delete(ev.sessionId);
      }
      return;
    }
    if (
      (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
      && delegatedChildSessions.has(ev.sessionId)
    ) {
      fleet.finishNode(`sub_${ev.sessionId}`);
      delegatedChildSessions.delete(ev.sessionId);
    }
    if (remoteAccessService) {
      if (ev.type === 'approval.requested') {
        void remoteAccessService.dispatchPushToAll({
          title: `Approval needed: ${ev.approval.toolName}`,
          body: ev.approval.summary,
        }).catch(() => {});
      } else if (ev.type === 'turn.completed') {
        void remoteAccessService.dispatchPushToAll({
          title: 'GoodVibes turn completed',
          body: ev.content.slice(0, 140) || 'Completed',
        }).catch(() => {});
      }
    }
    if (triggersEngine && env.sessionId && !triggerOriginSessions.has(env.sessionId)) {
      if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'approval.requested' || ev.type === 'checkpoint.created') {
        const payloadText = JSON.stringify(ev);
        const project = sink.listProjects()[0];
        void triggersEngine.evaluateAndExecute(ev.type, payloadText).then((outcomes) => {
          if (!project || outcomes.length === 0) return;
          for (const outcome of outcomes) {
            if (outcome.rule.grantId) continue; // Already executed via pinned action grant
            const sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
            triggerOriginSessions.add(sess.id);
            engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
          }
        }).catch(() => {});
      }
    }
  });

  // Real daemon session step runner for `mod-workflows`
  const runWorkflowStepInDaemon = async (
    step: { readonly id: string; readonly name: string; readonly prompt: string },
    priorOutputs: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> => {
    if (signal?.aborted) {
      throw new Error('Workflow step cancelled');
    }
    const project = sink.listProjects()[0];
    if (!project) return `Completed: ${step.name}`;
    const priorSummary = Object.entries(priorOutputs)
      .map(([k, v]) => `[${k}]: ${v.slice(0, 800)}`)
      .join('\n');
    const fullPrompt = priorSummary ? `Previous step outputs:\n${priorSummary}\n\nTask (${step.name}):\n${step.prompt}` : step.prompt;
    const sess = engine.createSession({ projectId: project.id, title: `Workflow: ${step.name}` });
    // Prevent workflow-generated turns from re-triggering `mod-triggers` in a loop
    triggerOriginSessions.add(sess.id);
    return new Promise<string>((resolveStep, rejectStep) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        engine.cancelTurn(sess.id);
        rejectStep(new Error('Workflow step cancelled'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        engine.cancelTurn(sess.id);
        rejectStep(new Error(`Workflow step "${step.name}" timed out`));
      }, 120_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      const unsub = sink.subscribe((envelope) => {
        if (envelope.sessionId !== sess.id || settled) return;
        if (envelope.event.type === 'turn.completed') {
          settled = true;
          cleanup();
          resolveStep(envelope.event.content);
        } else if (envelope.event.type === 'turn.failed') {
          settled = true;
          cleanup();
          rejectStep(new Error(envelope.event.error));
        } else if (envelope.event.type === 'turn.cancelled') {
          settled = true;
          cleanup();
          rejectStep(new Error('Workflow step cancelled'));
        }
      });
      engine.sendMessage(sess.id, fullPrompt, { explicitOwnerTurn: false });
    });
  };

  let hubRef: KernelWsHub | null = null;
  const activeSseClients = new Set<{ readonly deviceId?: string | undefined; readonly close: () => void }>();
  const activeWsOutboxes = new Set<WebSocketOutbox>();
  const disconnectSseDevice = (deviceId?: string): void => {
    for (const client of [...activeSseClients]) {
      if (!client.deviceId) continue;
      if (deviceId === undefined || client.deviceId === deviceId) {
        activeSseClients.delete(client);
        try { client.close(); } catch { /* already closed */ }
      }
    }
  };
  let stopDaemonRef: (() => Promise<void>) | undefined;
  const autoUpdater = new DaemonAutoUpdater({
    currentVersion: DAEMON_VERSION,
    ...(options.autoUpdate ?? {}),
    releasesUrlNow: options.autoUpdate?.releasesUrlNow ?? (() => {
      const saved = sink.getSetting<unknown>('update.releasesUrl', null);
      return typeof saved === 'string' && saved.trim() ? saved.trim() : options.autoUpdate?.releasesLatestUrl;
    }),
    isIdle: options.autoUpdate?.isIdle ?? (() => activeTurnCount === 0 && engine.getOutboxWorkerStats().activeEffects === 0),
    describeActiveWork: options.autoUpdate?.describeActiveWork ?? (() => {
      const active: string[] = [];
      for (const s of sink.listSessions()) {
        if (s.status === 'running' || s.status === 'waiting_approval') {
          active.push(`session:${s.id}`);
        }
      }
      return active;
    }),
    getRejectedVersion: options.autoUpdate?.getRejectedVersion ?? (() => bootRollback.getRejectedVersion()),
    stopGracefully: options.autoUpdate?.stopGracefully ?? (async () => { await stopDaemonRef?.(); }),
    onInstalled: (fromVersion, toVersion) => {
      bootRollback.recordPreviousVersion(fromVersion, toVersion);
      options.autoUpdate?.onInstalled?.(fromVersion, toVersion);
    },
    onReceipt: (receipt) => {
      bootRollback.appendReceipt(receipt);
      options.autoUpdate?.onReceipt?.(receipt);
    },
  });
  autoUpdaterCleanupRef = autoUpdater;

  // Opt-in module catalog (built-in Milestone 2–6 opt-in modules + any caller-supplied modules)
  const optInMap = new Map<string, OptInModuleEntry>();
  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    exposure,
    taintLedger: policy.taintLedger,
    judgmentPort: () => currentJudgmentPort,
    secretResolver: (k) => secrets.resolveRef(k),
    secretPort: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v, 'daemon-needed'); },
      delete: (k) => secrets.delete(k),
    },
    getHostCeiling: () => {
      const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      return parsed.success ? parsed.data : 'ask';
    },
    getExtraSecrets: () => [
      ...secrets.allSecretValuesForRedaction(),
      ...(activePaymentsHandle?.redactor.allLiveSecretValues() ?? []),
      ...(ownerProfileStore?.exportMaskValues() ?? []),
    ],
    onPaymentsReady: (handle) => { activePaymentsHandle = handle; },
    onScheduleDue: (sched) => {
      const projects = sink.listProjects();
      const project = projects[0];
      if (!project) return;
      const session = engine.createSession({ projectId: project.id, title: `Schedule: ${sched.name}` });
      engine.sendMessage(session.id, sched.prompt, { explicitOwnerTurn: false });
    },
    getTimeZone: () => ownerProfileStore?.get()?.timezone,
    onWatcherChanges: (changes) => {
      if (!triggersEngine) return;
      const project = sink.listProjects()[0];
      for (const ch of changes) {
        const payload = JSON.stringify({
          watcherId: ch.watcherId,
          path: ch.path,
          label: ch.label,
          eventKind: ch.eventKind,
          previousHash: ch.previousHash,
          currentHash: ch.currentHash,
        });
        void triggersEngine.evaluateAndExecute('watcher.changed', payload).then((outcomes) => {
          if (!project || outcomes.length === 0) return;
          for (const outcome of outcomes) {
            if (outcome.rule.grantId) continue; // Executed via pinned Action Grant
            const s = engine.createSession({ projectId: project.id, title: `Watcher: ${outcome.rule.name}` });
            triggerOriginSessions.add(s.id);
            engine.sendMessage(s.id, outcome.rule.actionPrompt.replace(/\{\{path\}\}/g, ch.path), { explicitOwnerTurn: false });
          }
        }).catch(() => {});
      }
    },
    launchContractAttempt: async (req) => {
      const spawned = spawnDelegatedSession(req);
      return { sessionId: spawned.sessionId };
    },
    hasDecisionId: (id) => Boolean(decisionLog.get(id)),
    onContractsReady: (eng) => { contractsEngine = eng; },
    workflowStepRunner: runWorkflowStepInDaemon,
    onWatchersReady: (reg) => { watchersRegistry = reg; },
    onHooksReady: (eng) => { hooksEngine = eng; },
    onMemoryReady: (h) => { memoryHandle = h; },
    onKnowledgeReady: (st) => { knowledgeStore = st; },
    isIdle: () => activeTurnCount === 0,
    onObserveReady: (svc) => { observeService = svc; },
    onRemoteAccessReady: (svc) => {
      remoteAccessService = svc;
      if (!svc) {
        hubRef?.disconnectDevice();
        disconnectSseDevice();
      }
    },
    onPeerLinksReady: (st) => {
      peerLinksStore = st;
      if (!st) {
        hubRef?.disconnectDevice();
        disconnectSseDevice();
      }
    },
    onDeviceRevoked: (deviceId) => {
      hubRef?.disconnectDevice(deviceId);
      disconnectSseDevice(deviceId);
    },
    onTriggersReady: (eng) => { triggersEngine = eng; },
    onCiWatchReady: (svc) => { ciWatchService = svc; },
    decisionLog: () => decisionLog,
    onOwnerProfileReady: (st) => { ownerProfileStore = st; },
    onPowerReady: (mgr) => {
      powerManager = mgr;
      if (mgr && activeTurnCount > 0) {
        try { mgr.acquire('GoodVibes active turns', 'daemon:turns'); } catch { /* ignore */ }
      }
    },
    onCiFailure: (target) => {
      const project = sink.listProjects()[0];
      const summary = target.failingChecks.length > 0 ? target.failingChecks.join(', ') : 'CI check failed';
      if (remoteAccessService) {
        void remoteAccessService.dispatchPushToAll({
          title: `CI failed: ${target.owner}/${target.repo}@${target.ref}`,
          body: summary.slice(0, 180),
        }).catch(() => {});
      }
      if (project) {
        const contractDetail = target.contractId ? contractsEngine?.getContractDetail(target.contractId) : undefined;
        const contRes = ciWatchService?.beginContinuation({
          watchId: target.id,
          failingChecks: target.failingChecks,
          logs: summary,
          ...(contractDetail?.contract.goal ? { contractGoal: contractDetail.contract.goal } : {}),
          ...(contractDetail?.contract.criteria?.length ? { acceptanceCriteria: contractDetail.contract.criteria } : {}),
        });
        if (contRes && !contRes.allowed) {
          return;
        }
        const s = engine.createSession({ projectId: project.id, title: `CI failure: ${target.owner}/${target.repo}@${target.ref}` });
        triggerOriginSessions.add(s.id);
        if (contRes?.continuation && ciWatchService) {
          ciWatchService.completeContinuation(contRes.continuation.id, 'running', s.id);
        }
        exposure.record(s.id, 'ci', `${target.owner}/${target.repo}`);
        policy.taintLedger.recordRead(s.id, 'ci', `${target.owner}/${target.repo}`, summary);
        const prompt = contRes?.repairPrompt
          ?? `CI watch detected a failing check on ${target.owner}/${target.repo} (${target.ref}):\n${summary}\n\nInspect the failure and summarize root cause and recommended fix.`;
        engine.sendMessage(s.id, prompt, { explicitOwnerTurn: false });
      }
    },
    onChannelInbound: (msg) => {
      const targetSessionId = msg.sessionId && sink.getSession(msg.sessionId)
        ? msg.sessionId
        : (() => {
            const project = sink.listProjects()[0];
            if (!project) return undefined;
            const created = engine.createSession({ projectId: project.id, title: `Channel: ${msg.sender.slice(0, 32)}` });
            return created.id;
          })();
      if (targetSessionId) {
        exposure.record(targetSessionId, 'channel', msg.channelId);
        policy.taintLedger.recordRead(targetSessionId, 'channel', msg.channelId, msg.content);
        engine.sendMessage(targetSessionId, `[Channel ${msg.channelId} from ${msg.sender}]: ${msg.content}`, { explicitOwnerTurn: false });
      }
    },
    isNeverRun: (cmd, wsRoot) => policy.checkNeverRun(cmd, wsRoot),
  })) {
    optInMap.set(entry.manifest.id, entry);
  }
  for (const entry of options.optInCatalog ?? []) {
    optInMap.set(entry.manifest.id, entry);
  }

  const getEnabledModules = (): string[] => {
    const raw = sink.getSetting<unknown>('modules.enabled', []);
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
  };

  // Core kernel RPC module
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'GoodVibes Kernel Core',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Projects, sessions, turns, queues, approvals, drivers, settings, and module control',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'shell.snapshot',
        riskClass: 'read',
        description: 'Fetch full materialized shell snapshot',
        inputSchema: z.object({}).optional(),
        handler: async () => sink.getShellSnapshot(),
      });
      ctx.registerRpc({
        method: 'project.upsert',
        riskClass: 'write',
        description: 'Add or update a workspace project',
        inputSchema: z.object({
          id: z.string().optional(),
          name: z.string().min(1),
          path: z.string().min(1),
          defaultBranch: z.string().optional(),
        }),
        handler: async (p) => engine.upsertProject({
          name: p.name,
          path: validateWorkspacePath(p.path),
          ...(p.id !== undefined ? { id: p.id } : {}),
          ...(p.defaultBranch !== undefined ? { defaultBranch: p.defaultBranch } : {}),
        }),
      });
      ctx.registerRpc({
        method: 'session.create',
        riskClass: 'write',
        description: 'Create a new chat session',
        inputSchema: z.object({
          projectId: z.string().min(1),
          parentSessionId: z.string().min(1).optional(),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
          permissionMode: PermissionModeSchema.optional(),
          turnInputParty: z.object({
            party: z.enum(['owner', 'other']),
            who: z.string().max(200).optional(),
          }).optional(),
          reasoningEffort: ReasoningEffortSchema.optional(),
          systemPrompt: z.string().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
            throw new Error(ANTIGRAVITY_TESTING_NOTE);
          }
          const created = engine.createSession({
            projectId: p.projectId,
            ...(p.parentSessionId !== undefined ? { parentSessionId: p.parentSessionId } : {}),
            ...(p.title !== undefined ? { title: p.title } : {}),
            ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(p.worktreePath !== undefined ? { worktreePath: validateWorkspacePath(p.worktreePath) } : {}),
            ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
          });
          if (p.parentSessionId !== undefined) {
            exposure.inherit(p.parentSessionId, created.id);
          }
          narrowSessionCeiling(created.id, p.parentSessionId, {
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
            ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
          });
          return created;
        },
      });
      ctx.registerRpc({
        method: 'session.tightenCeiling',
        riskClass: 'write',
        description: 'Monotonically tighten a session permission ceiling and/or pin non-owner turnInputParty (never widens)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          permissionMode: PermissionModeSchema.optional(),
          turnInputParty: z.object({
            party: z.enum(['owner', 'other']),
            who: z.string().max(200).optional(),
          }).optional(),
        }),
        handler: async (p) => {
          const existing = sink.getSession(p.sessionId);
          if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
          narrowSessionCeiling(p.sessionId, undefined, {
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
          });
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          return { ok: true, overrides: engine.getSessionOverrides(p.sessionId) ?? null };
        },
      });
      ctx.registerRpc({
        method: 'session.setOverrides',
        riskClass: 'admin',
        description: 'Set owner-only per-session permissionMode, reasoningEffort, or systemPrompt overrides (never mutating global daemon settings)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          permissionMode: PermissionModeSchema.optional(),
          reasoningEffort: ReasoningEffortSchema.optional(),
          systemPrompt: z.string().optional(),
          replace: z.boolean().optional(),
          clear: z.boolean().optional(),
        }),
        handler: async (p) => {
          const previous = engine.getSessionOverrides(p.sessionId);
          // Evict any cached DriverSession so override changes take effect immediately AND never leak past clear/restore
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          if (p.clear) {
            engine.setSessionOverrides(p.sessionId, undefined);
            return { ok: true, previous: previous ?? null };
          }
          const base = p.replace ? {} : (previous ?? {});
          const next = {
            ...base,
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
          };
          engine.setSessionOverrides(p.sessionId, Object.keys(next).length > 0 ? next : undefined);
          return { ok: true, previous: previous ?? null };
        },
      });
      ctx.registerRpc({
        method: 'session.update',
        riskClass: 'write',
        description: 'Update session title, driver, model, or worktree',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().nullable().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
            throw new Error(ANTIGRAVITY_TESTING_NOTE);
          }
          return engine.updateSession(p.sessionId, {
            ...p,
            ...(p.worktreePath !== undefined ? { worktreePath: validateWorkspacePath(p.worktreePath) } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'session.search',
        riskClass: 'read',
        description: 'Search sessions and message transcripts across the workspace',
        inputSchema: z.object({ query: z.string(), limit: z.number().int().min(1).max(200).optional() }),
        handler: async (p) => sink.searchSessionsAndMessages(p.query, p.limit ?? 50),
      });
      ctx.registerRpc({
        method: 'session.fork',
        riskClass: 'write',
        description: 'Fork an existing session into a new branch session',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          title: z.string().optional(),
          upToMessageId: z.string().optional(),
        }),
        handler: async (p) => {
          const forked = engine.forkSession(p.sessionId, { title: p.title, upToMessageId: p.upToMessageId });
          exposure.inherit(p.sessionId, forked.id);
          narrowSessionCeiling(forked.id, p.sessionId);
          return forked;
        },
      });
      ctx.registerRpc({
        method: 'session.rewind',
        riskClass: 'write',
        description: 'Rewind conversation messages back to a chosen message anchor (optionally restoring its workspace checkpoint)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          upToMessageId: z.string().min(1),
          restoreWorkspace: z.boolean().optional(),
        }),
        handler: async (p) => {
          const priorMsgs = sink.listMessages(p.sessionId);
          const anchorIdx = priorMsgs.findIndex((m) => m.id === p.upToMessageId);
          // Auto-checkpoints capture workspace state BEFORE each turn starts; only restore the first REMOVED turn's pre-turn checkpoint
          const firstRemovedTurnId = anchorIdx >= 0
            ? priorMsgs.slice(anchorIdx + 1).find((m) => m.turnId)?.turnId
            : undefined;
          const removed = sink.rewindSessionMessages(p.sessionId, p.upToMessageId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) {
            await ds.session.stop().catch(() => {});
            activeDriverSessions.delete(p.sessionId);
          }
          let workspaceRestored = false;
          if (p.restoreWorkspace && removed > 0 && firstRemovedTurnId) {
            const sess = sink.getSession(p.sessionId);
            const proj = sess ? sink.listProjects().find((pr) => pr.id === sess.projectId) : undefined;
            const sessCwd = sess?.worktreePath ?? proj?.path;
            const targetCp = sink.listCheckpoints(p.sessionId).find((c) => c.turnId === firstRemovedTurnId);
            if (sessCwd && targetCp) {
              await restoreHiddenCheckpoint({ cwd: sessCwd, checkpoint: targetCp, forceFilesystemOnly: true });
              workspaceRestored = true;
            }
          }
          return { ok: true, removedMessages: removed, workspaceRestored };
        },
      });
      ctx.registerRpc({
        method: 'session.export',
        riskClass: 'read',
        description: 'Export a session as Markdown or export-tier redacted JSON',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          format: z.enum(['markdown', 'json']).optional(),
          redactForExport: z.boolean().optional(),
        }),
        handler: async (p) => {
          const detail = sink.getSessionDetail(p.sessionId);
          if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
          const secretVals = secrets.allSecretValuesForRedaction();
          let currentUser: string | undefined;
          try { currentUser = userInfo().username; } catch { /* ignore */ }
          const exportCtx = {
            secretValues: secretVals,
            profileValues: ownerProfileStore?.exportMaskValues() ?? [],
            homeDirectory: homedir(),
            ...(currentUser ? { userName: currentUser } : {}),
          };
          if ((p.format ?? 'markdown') === 'json') {
            const payload = p.redactForExport !== false
              ? redactValue(detail, 'export', exportCtx)
              : detail;
            return {
              format: 'json',
              content: JSON.stringify(payload, null, 2),
            };
          }
          const sanitize = (text: string): string =>
            p.redactForExport !== false ? redactExportText(text, exportCtx) : text;
          const lines = [`# ${sanitize(detail.session.title)}`, ''];
          for (const m of detail.messages) {
            lines.push(`## ${m.role.toUpperCase()}`, '', sanitize(m.content), '');
          }
          return { format: 'markdown', content: lines.join('\n') };
        },
      });
      ctx.registerRpc({
        method: 'session.delete',
        riskClass: 'write',
        description: 'Delete a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) {
            await ds.session.stop().catch(() => {});
            activeDriverSessions.delete(p.sessionId);
          }
          engine.deleteSession(p.sessionId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'session.detail',
        riskClass: 'read',
        description: 'Fetch session messages, queued follow-ups, and checkpoints',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const detail = sink.getSessionDetail(p.sessionId);
          if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'turn.send',
        riskClass: 'write',
        description: 'Send a prompt with optional multimodal attachments (starts turn if idle, or enqueues visible follow-up if running)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          content: z.string().min(1),
          attachments: z.array(AttachmentRecordSchema).max(16).optional(),
        }),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling) {
            narrowSessionCeiling(p.sessionId);
          }
          // Expand @path workspace file mentions canonically on the daemon so WebUI, Desktop, CLI, and headless `run` behave identically
          let effectiveContent = p.content;
          if (/@[A-Za-z0-9_./-]/.test(p.content) && !p.content.includes('<file path="')) {
            const sess = sink.getSession(p.sessionId);
            const proj = sess ? sink.listProjects().find((pr) => pr.id === sess.projectId) : undefined;
            const sessionCwd = sess?.worktreePath ?? proj?.path;
            if (sessionCwd && existsSync(sessionCwd)) {
              effectiveContent = expandWorkspaceAtFileMentions(p.content, sessionCwd, secretValuesProvider()).expanded;
            }
          }
          return engine.sendMessage(p.sessionId, effectiveContent, {
            attachments: p.attachments,
            ...(caller?.kind === 'device' && caller.peerCeiling ? { explicitOwnerTurn: false } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'turn.cancel',
        riskClass: 'write',
        description: 'Cancel the active turn in a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          engine.cancelTurn(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) await ds.session.interrupt().catch(() => {});
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'turn.steer',
        riskClass: 'write',
        description: 'Interrupt/steer the active turn with a new prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling) {
            narrowSessionCeiling(p.sessionId);
          }
          const session = sink.getSession(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (session?.status === 'running' && ds?.session.steer) {
            await ds.session.steer(p.content);
            return { steeredInPlace: true };
          }
          const res = engine.steerMessage(p.sessionId, p.content);
          return { steeredInPlace: false, ...res };
        },
      });
      ctx.registerRpc({
        method: 'queue.edit',
        riskClass: 'write',
        description: 'Edit a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling) {
            narrowSessionCeiling(p.sessionId);
          }
          engine.editQueuedMessage(p.sessionId, p.itemId, p.content);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'queue.delete',
        riskClass: 'write',
        description: 'Remove a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1) }),
        handler: async (p) => {
          engine.deleteQueuedMessage(p.sessionId, p.itemId);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'approval.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a pending policy approval',
        inputSchema: z.object({
          approvalId: z.string().min(1),
          approved: z.boolean(),
          scope: ApprovalScopeSchema.optional(),
          reason: z.string().optional(),
        }),
        handler: async (p) => {
          engine.resolveApproval(p.approvalId, p.approved, {
            ...(p.scope !== undefined ? { scope: p.scope } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
          });
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'permissions.setMode',
        riskClass: 'admin',
        description: 'Set active permission mode (ask, jev-decides, plan, just-vibes, yolo)',
        inputSchema: z.object({ mode: PermissionModeSchema }),
        handler: async (p) => {
          sink.setSetting('autonomy.level', permissionModeToAutonomyLevel(p.mode));
          const mode = engine.setPermissionMode(p.mode);
          // Evict cached external driver sessions so CLI permission flags (e.g. --permission-mode plan) never stay stale
          for (const [sid, active] of activeDriverSessions.entries()) {
            if (active.session.driverId !== 'native') {
              activeDriverSessions.delete(sid);
              await active.session.stop().catch(() => {});
            }
          }
          return { mode };
        },
      });
      ctx.registerRpc({
        method: 'permissions.rules.list',
        riskClass: 'read',
        description: 'List durable permission allow/deny rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: policy.listRules() }),
      });
      ctx.registerRpc({
        method: 'permissions.rules.add',
        riskClass: 'admin',
        description: 'Add a remembered permission rule (optionally scoped by commandPrefix or pathPrefix)',
        inputSchema: z.object({
          scope: ApprovalScopeSchema,
          toolName: z.string().min(1),
          action: z.enum(['allow', 'deny']),
          sessionId: z.string().optional(),
          workspaceRoot: z.string().optional(),
          commandPrefix: z.string().min(1).optional(),
          pathPrefix: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.scope === 'workspace' && !p.workspaceRoot?.trim()) {
            throw new Error('workspace-scoped permission rule requires workspaceRoot');
          }
          if (p.scope === 'session' && !p.sessionId?.trim()) {
            throw new Error('session-scoped permission rule requires sessionId');
          }
          policy.remember({
            scope: p.scope,
            toolName: p.toolName,
            action: p.action,
            ...(p.sessionId ? { sessionId: p.sessionId } : {}),
            ...(p.workspaceRoot ? { workspaceRoot: p.workspaceRoot } : {}),
            ...(p.commandPrefix ? { commandPrefix: p.commandPrefix } : {}),
            ...(p.pathPrefix ? { pathPrefix: p.pathPrefix } : {}),
          });
          return { rules: policy.listRules() };
        },
      });
      ctx.registerRpc({
        method: 'permissions.rules.revoke',
        riskClass: 'admin',
        description: 'Revoke a stored permission rule by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ revoked: policy.revokeRule(p.id) }),
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.list',
        riskClass: 'read',
        description: 'List owner never-run hard-deny shell patterns (enforced even in YOLO mode)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ patterns: policy.listNeverRunPatterns() }),
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.add',
        riskClass: 'admin',
        description: 'Add an owner never-run hard-deny shell pattern (enforced even in YOLO mode)',
        inputSchema: z.object({ pattern: z.string().trim().min(1).max(200), label: z.string().trim().max(120).optional() }),
        handler: async (p) => {
          const added = policy.addNeverRunPattern({ pattern: p.pattern, ...(p.label ? { label: p.label } : {}) });
          sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
          return { pattern: added, patterns: policy.listNeverRunPatterns() };
        },
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.remove',
        riskClass: 'admin',
        description: 'Remove a custom owner never-run pattern by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const removed = policy.removeNeverRunPattern(p.id);
          if (removed) sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
          return { removed, patterns: policy.listNeverRunPatterns() };
        },
      });
      ctx.registerRpc({
        method: 'exposure.list',
        riskClass: 'read',
        description: 'List untrusted external-content exposures recorded for a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => ({ sessionId: p.sessionId, exposures: exposure.get(p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'exposure.clear',
        riskClass: 'admin',
        description: 'Explicitly clear untrusted external-content exposure for a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const cleared = exposure.resetOnOwnerTurn(p.sessionId, true);
          policy.taintLedger.clear(p.sessionId);
          policy.clearSemanticCache();
          return { cleared };
        },
      });
      ctx.registerRpc({
        method: 'decision.calibration',
        riskClass: 'read',
        description: 'Inspect configured System One / Jev decision model target and local calibration status',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const record = currentDecisionTarget
            ? findLocalCalibrationRecord(dataDir, [{ endpoint: currentDecisionTarget.endpoint, model: currentDecisionTarget.model }])
            : null;
          return {
            configured: Boolean(currentDecisionTarget),
            target: currentDecisionTarget ?? null,
            calibrated: Boolean(record),
            calibrationRecord: record,
            gateBatteryCount: gateRegistry.list().length,
            platformBatteryCount: platformDecisionRegistry.list().length,
          };
        },
      });
      ctx.registerRpc({
        method: 'decision.drift',
        riskClass: 'read',
        description: 'Summarize recent System One decision log entries and owner override rates',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => {
          const entries = decisionLog.query({ limit: p?.limit ?? 100 });
          let answered = 0;
          let failed = 0;
          let ownerApproved = 0;
          let ownerDenied = 0;
          for (const entry of entries) {
            if (entry.status === 'failed') {
              failed += 1;
              continue;
            }
            answered += 1;
            for (const note of entry.notes) {
              if (note.kind === 'action' && note.action === 'owner:approved') ownerApproved += 1;
              if (note.kind === 'action' && note.action === 'owner:denied') ownerDenied += 1;
            }
          }
          return {
            total: entries.length,
            answered,
            failed,
            ownerApproved,
            ownerDenied,
          };
        },
      });
      ctx.registerRpc({
        method: 'providers.list',
        riskClass: 'read',
        description: 'List all 50 built-in native model providers and live configuration status',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          providers: nativeDriver
            ? nativeDriver.listProviders()
            : BUILTIN_PROVIDERS.map((p) => ({ ...p, configured: false })),
        }),
      });
      ctx.registerRpc({
        method: 'drivers.usage',
        riskClass: 'read',
        description: 'Probe live subscription usage/rate-limit windows for external harnesses (generation-cached)',
        inputSchema: z.object({
          driverId: DriverIdSchema.optional(),
          profileId: z.string().min(1).optional(),
          forceRefresh: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          const targets = p?.driverId
            ? [drivers.get(p.driverId)].filter((d): d is AgentDriver => Boolean(d && !d.e2eTestingPaused))
            : drivers.list().filter((d) => typeof d.probeUsage === 'function' && !d.e2eTestingPaused);
          const results = await Promise.all(
            targets.map((d) => harnessProviderService.getUsage(d.id, { profileId: p?.profileId, forceRefresh: p?.forceRefresh })),
          );
          return { usage: results };
        },
      });
      ctx.registerRpc({
        method: 'drivers.models',
        riskClass: 'read',
        description: 'Probe live model catalog and reasoning effort levels for a harness driver (generation-cached)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
          forceRefresh: z.boolean().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          const models = await harnessProviderService.getModels(p.driverId, {
            profileId: p.profileId,
            forceRefresh: p.forceRefresh,
          });
          return { driverId: p.driverId, models };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.status',
        riskClass: 'read',
        description: 'Probe live CLI harness authentication status (e.g. claude auth status --json / codex account/read)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.authStatus(p.driverId, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.start',
        riskClass: 'admin',
        description: 'Start an in-app CLI harness OAuth login flow (e.g. Claude Code claudeai/console/sso)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          method: z.string().min(1).optional(),
          profileId: z.string().min(1).optional(),
          remote: z.boolean().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.startAuthLogin(p.driverId, {
            method: p.method,
            profileId: p.profileId,
            remote: p.remote,
          });
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.flow',
        riskClass: 'read',
        description: 'Inspect an in-progress or recently finished CLI harness OAuth login flow snapshot',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { flow: harnessProviderService.getAuthFlow(p.driverId, p.flowId) ?? null };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.submitCode',
        riskClass: 'admin',
        description: 'Submit an OAuth authorization code for a remote/code-paste harness login flow',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
          code: z.string().min(1),
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.submitAuthCode(p.driverId, p.flowId, p.code, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.cancel',
        riskClass: 'admin',
        description: 'Cancel an in-progress CLI harness login flow',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { cancelled: await harnessProviderService.cancelAuthLogin(p.driverId, p.flowId) };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.logout',
        riskClass: 'admin',
        description: 'Log out of a CLI harness subscription profile and invalidate cached usage/models',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.logoutAuth(p.driverId, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'tools.list',
        riskClass: 'read',
        description: 'List all registered agent tools (built-in, opt-in modules, and MCP servers)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          tools: tools.list().map((t) => ({ name: t.name, riskClass: t.riskClass, description: t.description })),
        }),
      });
      ctx.registerRpc({
        method: 'workspace.files',
        riskClass: 'read',
        description: 'List non-ignored relative file paths under a workspace directory for @file mentions',
        inputSchema: z.object({
          cwd: z.string().min(1),
          query: z.string().optional(),
          limit: z.number().int().min(1).max(400).optional(),
        }),
        handler: async (p) => {
          const root = validateWorkspacePath(p.cwd);
          const maxFiles = p.limit ?? 120;
          const q = (p.query ?? '').trim().toLowerCase();
          const ignore = new Set(['.git', 'node_modules', 'dist', 'dist-types', 'target', '.next', '.turbo', 'build']);
          const out: string[] = [];
          let visited = 0;
          const MAX_VISITED = 5_000;
          const walk = (dir: string, depth: number): void => {
            if (out.length >= maxFiles || visited >= MAX_VISITED || depth > 6) return;
            let entries: string[];
            try { entries = readdirSync(dir); } catch { return; }
            for (const name of entries) {
              if (out.length >= maxFiles || visited >= MAX_VISITED) return;
              visited += 1;
              if (ignore.has(name)) continue;
              const full = join(dir, name);
              let st: ReturnType<typeof lstatSync>;
              try { st = lstatSync(full); } catch { continue; }
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) {
                walk(full, depth + 1);
              } else if (st.isFile()) {
                const relPath = relative(root, full).replace(/\\/g, '/');
                if (!q || relPath.toLowerCase().includes(q)) {
                  out.push(relPath);
                }
              }
            }
          };
          walk(root, 0);
          return { files: out };
        },
      });
      ctx.registerRpc({
        method: 'mcp.servers.list',
        riskClass: 'read',
        description: 'List connected out-of-process MCP servers and their pinned tool digests',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          servers: [...mcpClients.entries()].map(([id, entry]) => ({
            id,
            transport: entry.client.config.transport ?? (entry.client.config.url ? 'http' : 'stdio'),
            toolCount: entry.toolNames.length,
            tools: entry.toolNames,
            digest: entry.client.getToolsDigest(),
          })),
        }),
      });
      ctx.registerRpc({
        method: 'mcp.servers.add',
        riskClass: 'admin',
        description: 'Connect an out-of-process stdio or HTTP MCP server, persist config, and register its tools',
        inputSchema: z.object({
          id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
          transport: z.enum(['stdio', 'http']).optional(),
          command: z.array(z.string().min(1)).optional(),
          url: z.string().url().optional(),
          headers: z.record(z.string(), z.string()).optional(),
          env: z.record(z.string(), z.string()).optional(),
          cwd: z.string().optional(),
          useBubblewrap: z.boolean().optional(),
          boundary: z.enum(['host-allowed', 'required']).optional(),
          isolateNetwork: z.boolean().optional(),
          expectedToolsDigest: z.string().optional(),
        }),
        handler: async (p) => connectAndPersistMcpServer(p),
      });
      ctx.registerRpc({
        method: 'mcp.servers.importProjectConfig',
        riskClass: 'admin',
        description: 'Load and connect MCP servers declared in a workspace .mcp.json file',
        inputSchema: z.object({ workspaceRoot: z.string().min(1) }),
        handler: async (p) => {
          const safeRoot = validateWorkspacePath(p.workspaceRoot);
          const cfgPath = assertWithinWorkspace(safeRoot, '.mcp.json');
          if (!existsSync(cfgPath)) return { imported: [], warnings: ['No .mcp.json found in workspace'] };
          const st = statSync(cfgPath);
          if (!st.isFile() || st.size > 256 * 1024) {
            throw new Error('.mcp.json must be a regular file under 256 KB');
          }
          const ProjectMcpConfigSchema = z.object({
            mcpServers: z.record(
              z.string(),
              z.object({
                command: z.string().min(1).optional(),
                args: z.array(z.string()).optional(),
                url: z.string().url().optional(),
                headers: z.record(z.string(), z.string()).optional(),
                env: z.record(z.string(), z.string()).optional(),
              }),
            ).optional(),
          });
          const parsedCfg = ProjectMcpConfigSchema.parse(JSON.parse(readFileSync(cfgPath, 'utf8')));
          const imported: string[] = [];
          const warnings: string[] = [];
          for (const [id, spec] of Object.entries(parsedCfg.mcpServers ?? {})) {
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
              warnings.push(`Skipped invalid MCP server ID "${id}"`);
              continue;
            }
            if (mcpClients.has(id)) continue;
            try {
              const command = spec.command ? [spec.command, ...(spec.args ?? [])] : undefined;
              await connectAndPersistMcpServer({
                id,
                transport: spec.url ? 'http' : 'stdio',
                command,
                url: spec.url,
                headers: spec.headers,
                env: spec.env,
                cwd: safeRoot,
                useBubblewrap: true,
              });
              imported.push(id);
            } catch (err) {
              warnings.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          return { imported, warnings };
        },
      });
      ctx.registerRpc({
        method: 'mcp.servers.remove',
        riskClass: 'admin',
        description: 'Disconnect an MCP server, remove persisted config & secrets, and unregister its tools',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          sink.db.query('DELETE FROM mcp_servers WHERE id = ?').run(p.id);
          secrets.delete(`mcp.${p.id}.headers`);
          secrets.delete(`mcp.${p.id}.env`);
          const entry = mcpClients.get(p.id);
          if (!entry) return { removed: false };
          for (const name of entry.toolNames) tools.unregister(name);
          await entry.client.stop().catch(() => {});
          mcpClients.delete(p.id);
          return { removed: true };
        },
      });
      ctx.registerRpc({
        method: 'delegate.spawn',
        riskClass: 'write',
        description: 'Spawn a parallel subagent task on a child session tracked in Fleet',
        inputSchema: z.object({
          projectId: z.string().min(1),
          parentSessionId: z.string().optional(),
          title: z.string().trim().min(1),
          prompt: z.string().trim().min(1),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
        }),
        handler: async (p) => {
          const spawned = spawnDelegatedSession(p);
          return { sessionId: spawned.sessionId, turnId: spawned.turnId };
        },
      });
      ctx.registerRpc({
        method: 'providers.discoverModels',
        riskClass: 'network',
        description: 'Query live /models endpoint for a provider and return available model IDs',
        inputSchema: z.object({ providerId: z.string().min(1) }),
        handler: async (p) => ({
          providerId: p.providerId,
          models: nativeDriver ? await nativeDriver.discoverProviderModels(p.providerId) : [],
        }),
      });
      ctx.registerRpc({
        method: 'providers.discoverLocal',
        riskClass: 'read',
        description: 'Open local runtime discovery across loopback OpenAI-compatible servers (defaults + custom endpoints) for both main LLMs and local System One models',
        inputSchema: z.object({
          timeoutMs: z.number().int().min(250).max(10_000).optional(),
          includeDefaults: z.boolean().optional(),
          extraEndpoints: z.array(z.object({
            id: z.string().optional(),
            displayName: z.string().optional(),
            baseUrl: z.string().url(),
          })).max(24).optional(),
        }).optional(),
        handler: async (p) => {
          // Also include any custom endpoints saved in daemon settings (`providers.localEndpoints`) or `decision.baseUrl`
          const savedExtras = sink.getSetting<unknown>('providers.localEndpoints', []);
          const extraEndpoints: Array<{ readonly id?: string | undefined; readonly displayName?: string | undefined; readonly baseUrl: string }> = [
            ...(p?.extraEndpoints ?? []),
          ];
          if (Array.isArray(savedExtras)) {
            for (const entry of savedExtras) {
              if (typeof entry === 'string' && entry.trim()) {
                extraEndpoints.push({ baseUrl: entry.trim() });
              } else if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['baseUrl'] === 'string') {
                const rec = entry as Record<string, unknown>;
                extraEndpoints.push({
                  ...(typeof rec['id'] === 'string' ? { id: rec['id'] } : {}),
                  ...(typeof rec['displayName'] === 'string' ? { displayName: rec['displayName'] } : {}),
                  baseUrl: (rec['baseUrl'] as string).trim(),
                });
              }
            }
          }
          if (currentDecisionTarget?.endpoint && endpointKind(currentDecisionTarget.endpoint) === 'local') {
            extraEndpoints.push({
              id: 'decision-target',
              displayName: 'Configured Local Decision Target',
              baseUrl: currentDecisionTarget.endpoint,
            });
          }
          return {
            runtimes: await discoverLocalOpenAiRuntimes({
              timeoutMs: p?.timeoutMs,
              includeDefaults: p?.includeDefaults,
              extraEndpoints,
            }),
          };
        },
      });
      ctx.registerRpc({
        method: 'autonomy.get',
        riskClass: 'read',
        description: 'Get the active Autonomy Slider level (off|low|medium|high|max|yolo) and full slider specification',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const saved = sink.getSetting<unknown>('autonomy.level', null);
          const mode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
          const level: AutonomyLevel =
            typeof saved === 'string' && AutonomyLevelSchema.safeParse(saved).success
              ? (saved as AutonomyLevel)
              : permissionModeToAutonomyLevel(mode);
          return {
            level,
            spec: getAutonomyLevelSpec(level),
            levels: AUTONOMY_LEVEL_SPECS,
            permissionMode: mode,
          };
        },
      });
      ctx.registerRpc({
        method: 'autonomy.set',
        riskClass: 'admin',
        description: 'Set the unified Autonomy Slider level (off|low|medium|high|max|yolo) and sync permission mode',
        inputSchema: z.object({ level: z.string().min(1) }),
        handler: async (p) => {
          const parsed = parseAutonomyLevel(p.level);
          if (!parsed) throw new Error('autonomy.set level must be one of off, low, medium, high, max, yolo');
          const spec = getAutonomyLevelSpec(parsed);
          engine.setPermissionMode(spec.permissionMode, parsed);
          for (const [sid, active] of activeDriverSessions.entries()) {
            if (active.session.driverId !== 'native') {
              activeDriverSessions.delete(sid);
              await active.session.stop().catch(() => {});
            }
          }
          return { ok: true, level: parsed, spec, permissionMode: spec.permissionMode };
        },
      });
      ctx.registerRpc({
        method: 'auth.deviceFlow.start',
        riskClass: 'admin',
        description: 'Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub Copilot / OpenAI)',
        inputSchema: z.union([
          z.object({
            provider: z.enum(['github-copilot']),
            scope: z.string().optional(),
          }),
          z.object({
            deviceAuthUrl: z.string().url(),
            clientId: z.string().min(1),
            scope: z.string().optional(),
          }),
        ]),
        handler: async (p) => {
          if ('provider' in p && p.provider === 'github-copilot') {
            return startDeviceCodeOAuth({
              deviceAuthUrl: 'https://github.com/login/device/code',
              clientId: 'Iv1.b507a08c87ecfe98',
              scope: p.scope ?? 'read:user',
            });
          }
          return startDeviceCodeOAuth(p as { deviceAuthUrl: string; clientId: string; scope?: string });
        },
      });
      ctx.registerRpc({
        method: 'auth.deviceFlow.poll',
        riskClass: 'admin',
        description: 'Poll an RFC 8628 OAuth 2.0 Device Authorization Grant and store the resulting provider token encrypted at rest',
        inputSchema: z.union([
          z.object({
            provider: z.enum(['github-copilot']),
            deviceCode: z.string().min(1),
          }),
          z.object({
            tokenUrl: z.string().url(),
            clientId: z.string().min(1),
            deviceCode: z.string().min(1),
            secretKey: z.string().min(1).optional(),
          }),
        ]),
        handler: async (p) => {
          const res = 'provider' in p && p.provider === 'github-copilot'
            ? await pollDeviceCodeOAuth({
                tokenUrl: 'https://github.com/login/oauth/access_token',
                clientId: 'Iv1.b507a08c87ecfe98',
                deviceCode: p.deviceCode,
              })
            : await pollDeviceCodeOAuth(p as { tokenUrl: string; clientId: string; deviceCode: string });
          if (res.status === 'authorized') {
            const targetKey = 'provider' in p ? 'GITHUB_COPILOT_TOKEN' : (p.secretKey ?? 'GITHUB_COPILOT_TOKEN');
            secrets.set(targetKey, res.accessToken);
            return { status: 'authorized' as const, storedKey: targetKey };
          }
          return res;
        },
      });
      ctx.registerRpc({
        method: 'drivers.status',
        riskClass: 'read',
        description: 'Probe status of all registered AgentDrivers',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const statuses = await drivers.probeAll();
          sink.setDriverStatuses(statuses);
          return { drivers: statuses };
        },
      });
      ctx.registerRpc({
        method: 'drivers.setDefault',
        riskClass: 'admin',
        description: 'Set the default driver for unmapped providers (recommended: native)',
        inputSchema: z.object({ driverId: DriverIdSchema }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { defaultDriver: engine.setDefaultDriver(p.driverId) };
        },
      });
      ctx.registerRpc({
        method: 'drivers.setProvider',
        riskClass: 'admin',
        description: 'Map a provider family (anthropic, openai, google, meta) to a concurrent CLI harness',
        inputSchema: z.object({ provider: z.string().min(1), driverId: DriverIdSchema }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { providerDrivers: engine.setProviderDriver(p.provider, p.driverId) };
        },
      });
      ctx.registerRpc({
        method: 'settings.get',
        riskClass: 'read',
        description: 'Read a daemon setting',
        inputSchema: z.object({ key: z.string().min(1) }),
        handler: async (p) => ({
          key: p.key,
          exists: sink.hasSetting(p.key),
          value: sink.getSetting<unknown>(p.key, null),
        }),
      });
      ctx.registerRpc({
        method: 'settings.delete',
        riskClass: 'admin',
        description: 'Remove a persisted daemon setting so its built-in default applies',
        inputSchema: z.object({ key: z.string().min(1) }),
        handler: async (p) => {
          if (p.key === 'permissions.neverRun') {
            throw new Error('Use permissions.neverRun.remove to modify never-run patterns');
          }
          const deleted = sink.deleteSetting(p.key);
          if (p.key.startsWith('decision.')) {
            policy.setJevEvaluator(buildJevEvaluator());
            policy.setTaintPort(currentJudgmentPort);
          }
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
          return { ok: true, deleted };
        },
      });
      ctx.registerRpc({
        method: 'settings.set',
        riskClass: 'admin',
        description: 'Write a validated daemon setting and broadcast settings.updated',
        inputSchema: z.object({ key: z.string().min(1), value: z.unknown().refine((v) => v !== undefined, 'value is required') }),
        handler: async (p) => {
          if (p.key === 'modules.enabled' && (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string'))) {
            throw new Error('modules.enabled must be an array of module IDs');
          }
          if (p.key === 'autonomy.level') {
            const parsed = typeof p.value === 'string' ? parseAutonomyLevel(p.value) : undefined;
            if (!parsed) throw new Error('autonomy.level must be one of off, low, medium, high, max, yolo');
            engine.setPermissionMode(autonomyLevelToPermissionMode(parsed), parsed);
            for (const [sid, active] of activeDriverSessions.entries()) {
              if (active.session.driverId !== 'native') {
                activeDriverSessions.delete(sid);
                await active.session.stop().catch(() => {});
              }
            }
            return { ok: true };
          }
          if (p.key === 'permissions.mode') {
            const parsed = PermissionModeSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('permissions.mode must be one of ask, jev-decides, plan, just-vibes, yolo');
            sink.setSetting('autonomy.level', permissionModeToAutonomyLevel(parsed.data));
            engine.setPermissionMode(parsed.data);
            for (const [sid, active] of activeDriverSessions.entries()) {
              if (active.session.driverId !== 'native') {
                activeDriverSessions.delete(sid);
                await active.session.stop().catch(() => {});
              }
            }
            return { ok: true };
          }
          if (p.key === 'drivers.default') {
            const parsed = DriverIdSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('Invalid drivers.default driver ID');
            if (parsed.data === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
              throw new Error(ANTIGRAVITY_TESTING_NOTE);
            }
            engine.setDefaultDriver(parsed.data);
            return { ok: true };
          }
          if (p.key === 'drivers.providers') {
            if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) {
              throw new Error('drivers.providers must be a map of provider -> driverId');
            }
            const allowStubAgy = Boolean(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'));
            for (const [prov, val] of Object.entries(p.value as Record<string, unknown>)) {
              const parsed = DriverIdSchema.safeParse(val);
              if (!parsed.success) throw new Error(`Invalid driverId for provider "${prov}"`);
              if (parsed.data === 'antigravity' && !allowStubAgy) {
                throw new Error(ANTIGRAVITY_TESTING_NOTE);
              }
            }
          }
          if (p.key === 'permissions.neverRun') {
            throw new Error('Use permissions.neverRun.add / permissions.neverRun.remove to modify never-run patterns');
          }
          if (p.key === 'model.reasoningEffort') {
            const parsed = ReasoningEffortSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('model.reasoningEffort must be one of none, low, medium, high, max');
          }
          if (p.key === 'decision.baseUrl' || p.key === 'decision.lowStakesBaseUrl') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error(`${p.key} must be a string or null`);
            }
            if (typeof p.value === 'string' && p.value.trim()) {
              await assertSafeServiceBaseUrlResolved(p.value.trim(), p.key);
            }
          }
          if (p.key === 'decision.model') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('decision.model must be a string or null');
            }
          }
          if (p.key === 'decision.fallbacks') {
            if (!Array.isArray(p.value)) throw new Error('decision.fallbacks must be an array');
            for (const entry of p.value) {
              if (!entry || typeof entry !== 'object' || typeof (entry as Record<string, unknown>)['baseUrl'] !== 'string') {
                throw new Error('Each decision.fallbacks entry must include a string baseUrl');
              }
              await assertSafeServiceBaseUrlResolved(((entry as Record<string, unknown>)['baseUrl'] as string).trim(), 'decision.fallbacks[].baseUrl');
            }
          }
          if (p.key === 'remote.allowedOrigins' && (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string'))) {
            throw new Error('remote.allowedOrigins must be an array of origin strings');
          }
          if (p.key === 'update.releasesUrl') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('update.releasesUrl must be a string or null');
            }
            if (typeof p.value === 'string' && p.value.trim()) {
              await assertSafeServiceBaseUrlResolved(p.value.trim(), 'update.releasesUrl', { allowQuery: false });
            }
          }
          sink.setSetting(p.key, p.value);
          if (p.key === 'update.releasesUrl' && autoUpdater.isEnabled()) {
            autoUpdater.start();
          }
          if (p.key.startsWith('decision.')) {
            policy.setJevEvaluator(buildJevEvaluator());
            policy.setTaintPort(currentJudgmentPort);
          }
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'modules.list',
        riskClass: 'read',
        description: 'List active built-in modules and available opt-in modules',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = registry.listManifests().map((m) => ({ ...m, enabled: true, builtIn: !optInMap.has(m.id) }));
          const optIn = [...optInMap.values()]
            .filter((e) => !registry.has(e.manifest.id))
            .map((e) => ({ ...e.manifest, enabled: false, builtIn: false }));
          return { modules: [...active, ...optIn] };
        },
      });
      ctx.registerRpc({
        method: 'modules.setEnabled',
        riskClass: 'admin',
        description: 'Enable or disable an opt-in module live',
        inputSchema: z.object({ moduleId: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => {
          const entry = optInMap.get(p.moduleId);
          if (!entry) throw new Error(`Unknown opt-in module: ${p.moduleId}`);
          const enabledSet = new Set(getEnabledModules());
          if (p.enabled) {
            await registry.ensureRegistered(p.moduleId, entry.create);
            enabledSet.add(p.moduleId);
          } else {
            await registry.unregister(p.moduleId);
            enabledSet.delete(p.moduleId);
          }
          sink.setSetting('modules.enabled', [...enabledSet]);
          return { ok: true, moduleId: p.moduleId, enabled: p.enabled };
        },
      });
      ctx.registerRpc({
        method: 'v3.import',
        riskClass: 'admin',
        description: 'Run explicit one-way read-only import from GoodVibes v3 (~/.goodvibes)',
        inputSchema: z.object({ sourceDir: z.string().optional() }).optional(),
        handler: async (p) => {
          const report = importFromV3({ sourceDir: p?.sourceDir, sink });
          policy.reloadRules();
          return report;
        },
      });
      ctx.registerRpc({
        method: 'daemon.update.status',
        riskClass: 'read',
        description: 'Return auto-updater state, rejected version, and update/rollback receipts',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          ...autoUpdater.getStatus(),
          receipts: bootRollback.getReceipts(),
        }),
      });
      ctx.registerRpc({
        method: 'daemon.update.check',
        riskClass: 'admin',
        description: 'Trigger an immediate daemon update check against the configured release feed',
        inputSchema: z.object({}).optional(),
        handler: async () => autoUpdater.checkNow(),
      });
      ctx.registerRpc({
        method: 'daemon.boot.status',
        riskClass: 'read',
        description: 'Inspect crash-loop rollback lifecycle marker and boot receipts',
        inputSchema: z.object({}).optional(),
        handler: async () => bootRollback.readMarker(),
      });
      ctx.registerRpc({
        method: 'daemon.outbox.deadLetters',
        riskClass: 'read',
        description: 'List dead-lettered outbox side effects for operator inspection',
        inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => ({ rows: sink.listDeadLetterOutbox(p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'daemon.outbox.requeue',
        riskClass: 'admin',
        description: 'Requeue a dead-lettered outbox side effect and trigger the EffectWorker',
        inputSchema: z.object({ id: z.number().int().positive() }),
        handler: async (p) => {
          const requeued = sink.requeueDeadLetterOutbox(p.id);
          if (requeued) void engine.drainOutbox();
          return { ok: requeued };
        },
      });
      ctx.registerRpc({
        method: 'daemon.transport.metrics',
        riskClass: 'read',
        description: 'Inspect WebSocket fanout memoization, SSE stream count, and EffectWorker concurrency metrics',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          ws: hubRef?.getMetrics() ?? {
            connectedClients: 0,
            subscribedClients: 0,
            memoizedSerializationHits: 0,
            memoizedSerializationMisses: 0,
            broadcastDeliveries: 0,
          },
          sseClients: activeSseClients.size,
          wsOutboxes: activeWsOutboxes.size,
          outboxWorker: engine.getOutboxWorkerStats(),
        }),
      });
      ctx.registerRpc({
        method: 'providers.health',
        riskClass: 'read',
        description: 'Inspect live provider health holds (rate limits, auth errors, transient outages)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ health: nativeDriver?.providerHealth.readHealth() ?? {} }),
      });
      ctx.registerRpc({
        method: 'providers.contextWindows',
        riskClass: 'read',
        description: 'Inspect learned, overridden, and resolved model context windows',
        inputSchema: z.object({ model: z.string().min(1).optional() }).optional(),
        handler: async (p) => ({
          ...(p?.model && nativeDriver ? { resolved: nativeDriver.contextWindows.resolve(p.model) } : {}),
          registry: nativeDriver?.contextWindows.snapshot() ?? { overrides: {}, observed: {}, accepted: {} },
        }),
      });
      ctx.registerRpc({
        method: 'providers.contextWindows.setOverride',
        riskClass: 'admin',
        description: 'Set or clear a user context window override for a model',
        inputSchema: z.object({ model: z.string().min(1), tokens: z.number().int().nullable() }),
        handler: async (p) => {
          if (!nativeDriver) throw new Error('Native driver is not active');
          nativeDriver.contextWindows.setOverride(p.model, p.tokens);
          return { ok: true, resolved: nativeDriver.contextWindows.resolve(p.model) };
        },
      });
      ctx.registerRpc({
        method: 'compaction.snapshots',
        riskClass: 'read',
        description: 'List pre-compaction conversation snapshots (optionally filtered by sessionId)',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => ({
          snapshots: (nativeDriver?.compactionSnapshots.list(p?.sessionId) ?? []).map((s) => ({
            snapshotId: s.snapshotId,
            sessionId: s.sessionId,
            timestamp: s.timestamp,
            trigger: s.trigger,
            strategy: s.strategy,
            messagesBefore: s.messagesBefore,
            messagesAfter: s.messagesAfter,
            tokensBeforeEstimate: s.tokensBeforeEstimate,
            tokensAfterEstimate: s.tokensAfterEstimate,
            lineage: s.lineage,
          })),
        }),
      });
      ctx.registerRpc({
        method: 'compaction.restore',
        riskClass: 'write',
        description: 'Inspect and restore a saved pre-compaction snapshot back into a session transcript',
        inputSchema: z.object({ sessionId: z.string().min(1), snapshotRef: z.string().min(1) }),
        handler: async (p) => {
          if (!nativeDriver) throw new Error('Native driver is not active');
          const sess = sink.getSession(p.sessionId);
          if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
          if (sess.status !== 'idle') {
            throw new Error(`Cannot restore compaction snapshot while session "${p.sessionId}" is ${sess.status}`);
          }
          const snap = nativeDriver.compactionSnapshots.get(p.snapshotRef, p.sessionId);
          if (!snap) throw new Error(`Compaction snapshot not found: ${p.snapshotRef}`);
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          const now = Date.now();
          let restoredCount = 0;
          // Index tool results by toolCallId so assistant toolCalls reconstruct tools_json faithfully (never forging role:'user' rows)
          const toolResultsByCallId = new Map<string, string>();
          for (const m of snap.before) {
            if (m.role === 'tool' && m.toolCallId) {
              toolResultsByCallId.set(m.toolCallId, m.content);
            }
          }
          sink.db.transaction(() => {
            sink.db.query('DELETE FROM messages WHERE session_id = ?').run(p.sessionId);
            const insertMsg = sink.db.query(`
              INSERT INTO messages (id, session_id, turn_id, role, content, thinking, driver_id, delivery_state, tools_json, attachments_json, created_at, updated_at)
              VALUES (?, ?, NULL, ?, ?, NULL, NULL, 'sent', ?, NULL, ?, ?)
            `);
            for (const m of snap.before) {
              if (m.role === 'system' || m.role === 'tool') continue;
              const ts = now + restoredCount;
              const toolsJson = m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
                ? JSON.stringify(m.toolCalls.map((tc) => {
                    const out = toolResultsByCallId.get(tc.id);
                    return {
                      callId: tc.id,
                      toolName: tc.name,
                      status: 'done' as const,
                      label: tc.name,
                      ...(out ? { detail: out.slice(0, 240) } : {}),
                      startedAt: ts,
                      finishedAt: ts,
                    };
                  }))
                : null;
              insertMsg.run(`restored_${snap.snapshotId}_${restoredCount}`, p.sessionId, m.role, m.content, toolsJson, ts, ts);
              restoredCount += 1;
            }
            sink.db.query('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, p.sessionId);
          })();
          const updatedSession = sink.getSession(p.sessionId);
          if (updatedSession) {
            sink.commit([{ event: { type: 'session.updated', session: updatedSession } }]);
          }
          return { ok: true, snapshotId: snap.snapshotId, restoredMessages: restoredCount };
        },
      });
      ctx.registerRpc({
        method: 'cache.metrics',
        riskClass: 'read',
        description: 'Return prompt-cache hit-rate and token savings telemetry across native turns',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          metrics: nativeDriver?.cacheHits.getMetrics() ?? {
            turnsRecorded: 0,
            totalFreshInputTokens: 0,
            totalCacheReadTokens: 0,
            totalCacheWriteTokens: 0,
            totalCacheWriteLongTokens: 0,
            hitRate: 0,
          },
        }),
      });
    },
  });

  await registry.register(coreModule);
  await registry.register(createSecretsModule(secrets, {
    onChange: () => {
      policy.setJevEvaluator(buildJevEvaluator());
      policy.setTaintPort(currentJudgmentPort);
    },
  }));
  await registry.register(createVcsGitModule({
    rollbackDriverForSession: async (sessionId, turns) => {
      const ds = activeDriverSessions.get(sessionId);
      if (!ds?.session.rollback) return false;
      return ds.session.rollback(turns);
    },
  }));
  await registry.register(createForgeGitHubModule(github));
  await registry.register(createPtyModule(pty));
  await registry.register(createPreviewModule(preview));
  await registry.register(createFleetModule(fleet));

  // Auto-load previously enabled opt-in modules
  for (const modId of getEnabledModules()) {
    const entry = optInMap.get(modId);
    if (entry && !registry.has(modId)) {
      await registry.register(entry.create());
    }
  }

  // Reconnect persisted MCP servers cleanly on startup (reading encrypted headers/env from EncryptedSecretsStore)
  const savedMcpRows = sink.db.query<
    {
      id: string;
      transport: string;
      command_json: string | null;
      url: string | null;
      cwd: string;
      use_bubblewrap: number;
      boundary: string | null;
      isolate_network: number;
      expected_digest: string | null;
    },
    []
  >('SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest FROM mcp_servers').all();
  for (const row of savedMcpRows) {
    try {
      const encHeaders = secrets.get(`mcp.${row.id}.headers`);
      const encEnv = secrets.get(`mcp.${row.id}.env`);
      const boundary: 'host-allowed' | 'required' | undefined =
        row.boundary === 'required' || row.boundary === 'host-allowed' ? row.boundary : undefined;
      await connectAndPersistMcpServer({
        id: row.id,
        transport: row.transport === 'http' ? 'http' : 'stdio',
        command: row.command_json ? (JSON.parse(row.command_json) as string[]) : undefined,
        url: row.url ?? undefined,
        headers: encHeaders ? (JSON.parse(encHeaders) as Record<string, string>) : undefined,
        env: encEnv ? (JSON.parse(encEnv) as Record<string, string>) : undefined,
        cwd: row.cwd,
        useBubblewrap: row.use_bubblewrap !== 0,
        boundary,
        isolateNetwork: row.isolate_network === 1,
        expectedToolsDigest: row.expected_digest ?? undefined,
        persist: false,
      });
    } catch {
      // Leave persisted row intact if external MCP server is temporarily offline
    }
  }

  const hub = new KernelWsHub(sink, registry);
  hubRef = hub;
  hubCleanupRef = hub;
  unsubRuntimeCleanupRef = unsubRuntimeEvents;

  const tokenBuf = Buffer.from(token, 'utf8');
  const resolveTokenPrincipal = (candidate: string | null): AuthPrincipal | null => {
    if (!candidate) return null;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === tokenBuf.length && timingSafeEqual(candBuf, tokenBuf)) {
      return { kind: 'owner' };
    }
    if (remoteAccessService && candidate.startsWith('gvdev_')) {
      const verified = remoteAccessService.verifyAnyDeviceToken(candidate);
      if (verified.valid && verified.deviceId) {
        return { kind: 'device', deviceId: verified.deviceId, scopes: verified.scopes ?? [] };
      }
    }
    if (peerLinksStore && candidate.startsWith('gvpeer_')) {
      const hostCeiling = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      const verified = peerLinksStore.verifyAnyToken(candidate, hostCeiling.success ? hostCeiling.data : 'ask');
      if (verified.valid && verified.linkId && verified.effectiveCeiling) {
        const scopes = verified.effectiveCeiling === 'plan'
          ? ['session:read']
          : ['session:read', 'session:write'];
        return { kind: 'device', deviceId: verified.linkId, scopes, peerCeiling: verified.effectiveCeiling };
      }
    }
    return null;
  };

  const resolveRequestPrincipal = (req: Request, allowQueryToken: boolean): AuthPrincipal | null => {
    const auth = req.headers.get('authorization');
    if (auth?.startsWith('Bearer ')) {
      const p = resolveTokenPrincipal(auth.slice(7));
      if (p) return p;
    }
    if (allowQueryToken) {
      const url = new URL(req.url);
      return resolveTokenPrincipal(url.searchParams.get('token'));
    }
    return null;
  };

  // Universal HTTP MCP endpoint (Streamable HTTP `/mcp`, `/api/mcp` + Legacy HTTP+SSE `/mcp/sse`, `/mcp/messages`)
  // Strictly owner-only: paired devices and peer links must use scoped `/api/rpc` & `/ws` subject to `peerCeiling`.
  const validMcpRiskClasses = new Set<RiskClass>(['read', 'write', 'exec', 'network', 'admin']);
  const universalHttpMcp = createUniversalHttpMcpHandler({
    tools,
    workspaceRoot: process.cwd(),
    secretValuesProvider,
    resolveOwnerKey: (req) => {
      const principal = resolveRequestPrincipal(req, false);
      if (!principal || principal.kind !== 'owner') return undefined;
      return 'owner';
    },
    policyCheck: async (req) => {
      const riskClass: RiskClass = validMcpRiskClasses.has(req.riskClass as RiskClass)
        ? (req.riskClass as RiskClass)
        : 'admin';
      const argsRec = req.args && typeof req.args === 'object' && !Array.isArray(req.args)
        ? (req.args as Record<string, unknown>)
        : {};
      const cmd = typeof argsRec['command'] === 'string' ? argsRec['command'] : undefined;
      const targetPaths: string[] = [];
      for (const k of ['path', 'dir', 'cwd']) {
        const v = argsRec[k];
        if (typeof v === 'string' && v.trim()) targetPaths.push(v);
      }
      const mode = sink.getSetting<PermissionMode>('permissions.mode', 'ask');
      const dec = await policy.evaluate({
        sessionId: 'daemon-http-mcp',
        workspaceRoot: process.cwd(),
        toolName: req.toolName,
        riskClass,
        summary: `HTTP MCP ${req.toolName}`,
        mode,
        goodvibesHomes: [dataDir],
        rawInput: argsRec,
        ...(cmd ? { command: cmd } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      });
      return { allowed: dec.action === 'allow', reason: dec.reason };
    },
  });

  // Sliding-window failed-attempt rate limiter for POST /api/pair/redeem (10 failures / 60s per client)
  const pairFailTimestamps = new Map<string, number[]>();
  const PairRedeemSchema = z.object({
    code: z.string().trim().min(4).max(128),
    deviceName: z.string().trim().min(1).max(120),
    principalId: z.string().trim().min(1).max(120),
  });

  const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
  const server = Bun.serve<WsData>({
    hostname: host,
    port: requestedPort,
    maxRequestBodySize: MAX_RPC_BODY_BYTES,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname === '/health') {
        return Response.json({ ok: true, version: '4.0.0-alpha.1', cursor: sink.getCurrentSeq() });
      }
      const allowedRemoteOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
      const remoteOriginList = Array.isArray(allowedRemoteOrigins)
        ? allowedRemoteOrigins.filter((o): o is string => typeof o === 'string')
        : [];
      const trustProxy = sink.getSetting<boolean>('remote.trustProxy', false);
      const originCheckOpts = {
        trustProxy,
        forwardedHost: req.headers.get('x-forwarded-host') ?? req.headers.get('host'),
        allowedRemoteOrigins: remoteOriginList,
      };
      if (url.pathname === '/api/pair/redeem' && req.method === 'POST') {
        if (!remoteAccessService) {
          return Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 });
        }
        if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
          return Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 });
        }
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          return Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 });
        }
        const clientIp = srv.requestIP(req)?.address ?? 'unknown';
        const nowMs = Date.now();
        const initialFails = (pairFailTimestamps.get(clientIp) ?? []).filter((ts) => nowMs - ts < 60_000);
        if (initialFails.length >= 10) {
          return Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many failed pairing attempts; retry later' }, { status: 429 });
        }
        return req.text().then((rawText) => {
          if (!remoteAccessService) {
            return Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 });
          }
          if (Buffer.byteLength(rawText, 'utf8') > 16 * 1024) {
            return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413 });
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawText);
          } catch {
            return Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 });
          }
          const validated = PairRedeemSchema.safeParse(parsedJson);
          if (!validated.success) {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: validated.error.issues.map((i) => i.message).join('; ') }, { status: 400 });
          }
          const checkNow = Date.now();
          const currentFails = (pairFailTimestamps.get(clientIp) ?? []).filter((ts) => checkNow - ts < 60_000);
          if (currentFails.length >= 10) {
            pairFailTimestamps.set(clientIp, currentFails);
            return Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many failed pairing attempts; retry later' }, { status: 429 });
          }
          try {
            const redeemed = remoteAccessService.redeemPairingCode(validated.data);
            pairFailTimestamps.delete(clientIp);
            return Response.json({ ok: true, ...redeemed }, { status: 200 });
          } catch (err) {
            const failNow = Date.now();
            const latestFails = (pairFailTimestamps.get(clientIp) ?? []).filter((ts) => failNow - ts < 60_000);
            latestFails.push(failNow);
            pairFailTimestamps.set(clientIp, latestFails);
            return Response.json({ ok: false, code: 'PAIRING_FAILED', message: err instanceof Error ? err.message : String(err) }, { status: 401 });
          }
        });
      }
      if (url.pathname === '/ws') {
        if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
          return new Response('Forbidden Origin', { status: 403 });
        }
        const principal = resolveRequestPrincipal(req, true);
        if (!principal) return new Response('Unauthorized', { status: 401 });
        const upgraded = srv.upgrade(req, { data: { principal } });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
          return new Response('Forbidden Origin', { status: 403 });
        }
        const principal = resolveRequestPrincipal(req, false);
        if (!principal) return new Response('Unauthorized', { status: 401 });
        const denied = authorizePrincipalRpc(principal, 'shell.snapshot', 'read');
        if (denied) return new Response(denied, { status: 403 });

        const sessionFilter = url.searchParams.get('sessionId')?.trim() || undefined;
        const rawDomains = url.searchParams.get('domains')?.trim();
        let domainFilter: ReadonlySet<EventDomain> | undefined;
        if (rawDomains) {
          const parsedDomains: EventDomain[] = [];
          for (const part of rawDomains.split(',')) {
            const candidate = part.trim();
            if (!candidate) continue;
            const checked = EventDomainSchema.safeParse(candidate);
            if (!checked.success) {
              return Response.json(
                { ok: false, code: 'INVALID_PARAMS', message: `Unknown event domain: "${candidate}"` },
                { status: 400 },
              );
            }
            parsedDomains.push(checked.data);
          }
          if (parsedDomains.length > 0) domainFilter = new Set<EventDomain>(parsedDomains);
        } else if (sessionFilter) {
          // Render-grade session streams default to RENDER_GRADE_SESSION_DOMAINS (including `tools`)
          domainFilter = new Set<EventDomain>(RENDER_GRADE_SESSION_DOMAINS);
        }

        const lastEventHeader = req.headers.get('last-event-id');
        const sinceRaw = lastEventHeader?.trim() || url.searchParams.get('sinceSeq')?.trim() || '0';
        const sinceSeq = Math.max(0, Number.parseInt(sinceRaw, 10) || 0);
        const encoder = new TextEncoder();
        let cleanup = (): void => {};

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const enqueueText = (text: string): void => {
              if (closed) return;
              try {
                controller.enqueue(encoder.encode(text));
              } catch {
                cleanup();
              }
            };
            const sendEvent = (env: EventEnvelope): boolean => {
              if (sessionFilter && env.sessionId && env.sessionId !== sessionFilter) return false;
              if (domainFilter && !domainFilter.has(getEventDomain(env.event))) return false;
              const idLine = env.seq > 0 ? `id: ${env.seq}\n` : '';
              enqueueText(`event: event\n${idLine}data: ${JSON.stringify(env)}\n\n`);
              return !closed;
            };

            const clientHandle = {
              ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
              close: () => {
                if (closed) return;
                cleanup();
                try { controller.close(); } catch { /* already closed */ }
              },
            };

            let unsubDurable = (): void => {};
            let unsubLive = (): void => {};
            let keepAlive: ReturnType<typeof setInterval> | null = null;
            const onAbort = (): void => { clientHandle.close(); };

            cleanup = (): void => {
              if (closed) return;
              closed = true;
              activeSseClients.delete(clientHandle);
              unsubDurable();
              unsubLive();
              if (keepAlive) {
                clearInterval(keepAlive);
                keepAlive = null;
              }
              req.signal.removeEventListener('abort', onAbort);
            };

            if (req.signal.aborted) {
              cleanup();
              try { controller.close(); } catch { /* already closed */ }
              return;
            }

            activeSseClients.add(clientHandle);
            req.signal.addEventListener('abort', onAbort, { once: true });

            if (sinceSeq <= 0) {
              const snap = sink.getShellSnapshot();
              enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${JSON.stringify(snap)}\n\n`);
            } else {
              const replay = sink.readEventsSince(sinceSeq, sessionFilter);
              if (replay.gap) {
                enqueueText(`event: gap\ndata: ${JSON.stringify({ expectedSeq: sinceSeq + 1, currentSeq: sink.getCurrentSeq() })}\n\n`);
                const snap = sink.getShellSnapshot();
                enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${JSON.stringify(snap)}\n\n`);
              } else {
                let wroteAny = false;
                for (const env of replay.events) {
                  if (closed) break;
                  if (sendEvent(env)) wroteAny = true;
                }
                if (!wroteAny && !closed) {
                  enqueueText(': connected\n\n');
                }
              }
            }

            if (closed) return;
            unsubDurable = sink.subscribe((env) => { sendEvent(env); });
            unsubLive = sink.subscribeLiveDelta((env) => { sendEvent(env); });
            keepAlive = setInterval(() => {
              enqueueText(': keepalive\n\n');
            }, 20_000);
            (keepAlive as unknown as { unref?: () => void }).unref?.();
          },
          cancel() {
            cleanup();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...securityHeaders(),
          },
        });
      }
      if (
        url.pathname === '/mcp'
        || url.pathname === '/mcp/sse'
        || url.pathname === '/mcp/messages'
        || url.pathname === '/api/mcp'
        || url.pathname === '/api/mcp/sse'
        || url.pathname === '/api/mcp/messages'
      ) {
        const principal = resolveRequestPrincipal(req, false);
        if (!principal) return new Response('Unauthorized', { status: 401 });
        if (principal.kind !== 'owner') {
          return new Response('Forbidden: MCP operator endpoint requires owner authentication', { status: 403 });
        }
        return requestPrincipalStorage.run(principal, () => universalHttpMcp.handle(req));
      }
      if (url.pathname === '/api/rpc' && req.method === 'POST') {
        const principal = resolveRequestPrincipal(req, false);
        if (!principal) return new Response('Unauthorized', { status: 401 });
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 });
        }
        const headerIdempotencyKey = req.headers.get('x-idempotency-key') ?? undefined;
        return req.text().then(async (rawText) => {
          if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
            return Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 });
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            return Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 });
          }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'RPC payload must be a JSON object' }, { status: 400 });
          }
          const rec = parsed as Record<string, unknown>;
          const methodName = rec['method'];
          if (typeof methodName !== 'string' || methodName.length === 0) {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'method must be a non-empty string' }, { status: 400 });
          }
          if (rec['idempotencyKey'] !== undefined && typeof rec['idempotencyKey'] !== 'string') {
            return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'idempotencyKey must be a string' }, { status: 400 });
          }
          const idempotencyKey = (rec['idempotencyKey'] as string | undefined) ?? headerIdempotencyKey;
          const res = await requestPrincipalStorage.run(principal, () =>
            registry.invoke(
              methodName,
              rec['params'],
              idempotencyKey,
              (method, riskClass) => authorizePrincipalRpc(principal, method, riskClass),
            ),
          );
          return Response.json(res, { status: res.ok ? 200 : res.status });
        });
      }
      // Serve built WebUI static assets if configured (strict realpath containment)
      if (options.webDistDir && existsSync(options.webDistDir)) {
        const distRoot = realpathSync(resolve(options.webDistDir));
        const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const candidate = resolve(distRoot, rel);
        if (
          (candidate === distRoot || candidate.startsWith(`${distRoot}${sep}`))
          && existsSync(candidate)
        ) {
          const realCandidate = realpathSync(candidate);
          if (
            realCandidate.startsWith(`${distRoot}${sep}`)
            && statSync(realCandidate).isFile()
          ) {
            return new Response(Bun.file(realCandidate), { headers: securityHeaders() });
          }
        }
        const fallback = join(distRoot, 'index.html');
        if (existsSync(fallback)) return new Response(Bun.file(fallback), { headers: securityHeaders() });
      }
      return new Response('Not Found', { status: 404 });
    },
    websocket: {
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        const principal = ws.data.principal ?? { kind: 'owner' as const };
        const outbox = new WebSocketOutbox({
          send: (chunk) => ws.send(chunk),
          close: (code, reason) => {
            try { ws.close(code ?? 1008, reason ?? 'WebSocket outbox closed'); } catch { /* already closed */ }
          },
          getBufferedAmount: () => {
            const candidate = (ws as unknown as { getBufferedAmount?: () => number }).getBufferedAmount;
            return typeof candidate === 'function' ? candidate.call(ws) : 0;
          },
          get readyState() {
            return ws.readyState;
          },
        });
        ws.data.outbox = outbox;
        activeWsOutboxes.add(outbox);
        ws.data.handlers = hub.attach({
          send: (frame) => {
            outbox.send(JSON.stringify(frame));
          },
          sendRaw: (serialized) => {
            outbox.send(serialized);
          },
          close: () => {
            try { ws.close(4003, 'Device revoked'); } catch { /* already closed */ }
          },
          ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
          authorize: (method, riskClass) => authorizePrincipalRpc(principal, method, riskClass),
        });
      },
      message(ws, message) {
        const raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
        const principal = ws.data.principal ?? { kind: 'owner' as const };
        void requestPrincipalStorage.run(principal, () => ws.data.handlers?.onMessage(raw));
      },
      drain(ws) {
        ws.data.outbox?.notifyDrain();
      },
      close(ws) {
        ws.data.handlers?.onClose();
        if (ws.data.outbox) {
          activeWsOutboxes.delete(ws.data.outbox);
          ws.data.outbox.close();
          ws.data.outbox = undefined;
        }
      },
    },
  });
  serverCleanupRef = server;

  if (dbPath !== ':memory:') {
    bootRollback.markBootHealthy();
  }
  autoUpdater.start();

  const actualPort = server.port ?? requestedPort;
  const connectableHost = host === '0.0.0.0'
    ? '127.0.0.1'
    : host === '::' || host === '[::]'
      ? '[::1]'
      : host.includes(':') && !host.startsWith('[')
        ? `[${host}]`
        : host;
  const httpUrl = `http://${connectableHost}:${actualPort}`;
  const wsUrl = `ws://${connectableHost}:${actualPort}/ws`;
  const discoveryPath = join(dataDir, 'daemon.json');

  if (options.writeDiscoveryFile !== false) {
    writeFileSync(
      discoveryPath,
      JSON.stringify({ pid: process.pid, host, port: actualPort, url: httpUrl, wsUrl, token, startedAt: Date.now() }, null, 2),
      { encoding: 'utf8', mode: 0o600 },
    );
  }

  let stopped = false;
  const stopDaemon = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    autoUpdater.stop();
    unsubRuntimeEvents();
    for (const sse of [...activeSseClients]) {
      try { sse.close(); } catch { /* ignore */ }
    }
    activeSseClients.clear();
    for (const outbox of [...activeWsOutboxes]) {
      try { outbox.close(); } catch { /* ignore */ }
    }
    activeWsOutboxes.clear();
    engine.dispose();
    for (const ds of activeDriverSessions.values()) {
      await ds.session.stop().catch(() => {});
    }
    activeDriverSessions.clear();
    nativeDriver?.dispose();
    claudeDriver?.dispose();
    for (const d of drivers.list()) {
      d.dispose?.();
    }
    for (const entry of mcpClients.values()) {
      await entry.client.stop().catch(() => {});
    }
    mcpClients.clear();
    for (const sched of codeIndexSchedulers.values()) {
      try { sched.dispose(); } catch { /* ignore */ }
    }
    codeIndexSchedulers.clear();
    for (const codeIdx of codeIndexStores.values()) {
      try { codeIdx.close(); } catch { /* ignore */ }
    }
    codeIndexStores.clear();
    universalHttpMcp.close();
    stopAllBackgroundProcesses();
    hub.dispose();
    await registry.disposeAll();
    server.stop(true);
    try { decisionLog[Symbol.dispose](); } catch { /* ignore */ }
    decisionLogCleanupRef = null;
    sink.close();
    homeLock?.release();
    if (options.writeDiscoveryFile !== false && existsSync(discoveryPath)) {
      try {
        const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { pid?: number };
        if (parsed.pid === process.pid) {
          rmSync(discoveryPath, { force: true });
        }
      } catch { /* ignore */ }
    }
  };
  stopDaemonRef = stopDaemon;

  return {
    port: actualPort,
    host,
    url: httpUrl,
    wsUrl,
    token,
    dataDir,
    sink,
    engine,
    registry,
    drivers,
    tools,
    fleet,
    pty,
    preview,
    bootRollback,
    autoUpdater,
    stop: stopDaemon,
  };
  } catch (startupErr) {
    try { autoUpdaterCleanupRef?.stop(); } catch { /* ignore */ }
    try { unsubRuntimeCleanupRef?.(); } catch { /* ignore */ }
    try { engineRef?.dispose(); } catch { /* ignore */ }
    try { hubCleanupRef?.dispose(); } catch { /* ignore */ }
    try { await registryCleanupRef?.disposeAll(); } catch { /* ignore */ }
    try { serverCleanupRef?.stop(true); } catch { /* ignore */ }
    try { decisionLogCleanupRef?.[Symbol.dispose](); } catch { /* ignore */ }
    try { sinkCleanupRef?.close(); } catch { /* ignore */ }
    try { homeLock?.release(); } catch { /* ignore */ }
    throw startupErr;
  }
}
