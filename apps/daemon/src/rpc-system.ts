import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalScopeSchema,
  AUTONOMY_LEVEL_SPECS,
  AutonomyLevelSchema,
  autonomyLevelToPermissionMode,
  DriverIdSchema,
  getAutonomyLevelSpec,
  HISTORY_AS_TEXT,
  isHistoryTokens,
  isProgramChoiceKey,
  isPurchaseWait,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  PROGRAM_SWITCHES,
  PURCHASE_WAIT,
  ReasoningEffortSchema,
  SCHEDULES_AND_WATCHERS,
  type AutonomyLevel,
  type DriverId,
  type ModuleContext,
  type PermissionMode,
  unrefTimer,
  USAGE_SWITCHES,
} from '@goodvibes/contracts';
import { assertProviderDriverCompatible, type DriverSession } from '@goodvibes/driver-core';
import { archiveLegacyV3ToSubdir, importFromV3 } from '@goodvibes/import-v3';
import { validateRelayUrl } from './opt-in-ports.ts';
import { findLocalCalibrationRecord, gateRegistry, platformDecisionRegistry } from '@goodvibes/policy';
import { redactValue } from '@goodvibes/redaction';
import { assertSafePublicHttpsUrlResolved, assertSafeServiceBaseUrlResolved, ONLY_TO_SAVE, removeIfUnfinished } from '@goodvibes/sandbox';
import {
  assertPrincipalCanAccessSession,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  cleanRpcOutputForPrincipal,
  getPrincipalAllowedSessionIds,
  isAdminPrincipal, isPeerPrincipal,
  isRestrictedDevicePrincipal,
  isValidWildcardOriginPattern,
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  LOCAL_EMBEDDINGS_REPLICATED_SETTING,
  reclampAllSessionCeilingsForLiveGlobal,
  requestPrincipalStorage,
  sanitizeSnapshotForPrincipal,
  SESSION_CEILING_SETTING_PREFIX,
  toPrincipalIdempotencyScope,
  validateWorkspacePath,
  withKeyedLock,
} from './auth-principals.ts';
import type { DaemonContext, PhoneCommandResultRecord } from './daemon-context.ts';
import { buildDaemonPerfMetricsSnapshot, buildTransportMetricsSnapshot } from './daemon-perf.ts';
import { applyEventRetentionPolicyFromSettings, buildDaemonDbDiagnostics, validateEventRetentionSetting } from './daemon-storage.ts';
import { DECISION_KEYS_SETTING } from './decision-model.ts';
import { findSameProject, HandoffProjectSchema } from './handoff-folders.ts';
import { isAllowedDecisionSecretKey, isAllowedEmbeddingsSecretKey } from './judgment-wiring.ts';
import { lateAnswerLine, NO_PHONE_ANSWER } from './phone-command-store.ts';
import { PROJECT_PLACES_SETTING } from './project-places.ts';
import { parseTunnelHostname, TUNNEL_HOSTNAME_SETTING } from './remote-origins.ts';
import { discoverProjectSkills, isSameFolder, projectFolderFor, projectToStartIn } from './work-project.ts';

const ADMIN_ONLY_SETTING_PREFIXES = [
  'owner.',
  'cloudflare.',
  'session.overrides.',
  'session.ceiling.',
  'local.',
  'remote.',
  'cluster.',
  'peers.',
  'peer.',
  'peer_link.',
  'embeddings.',
  'decision.',
  'mcp.',
  'v3.',
  'auth.',
  'security.',
  'secrets.',
  'tailscale.',
  'update.',
  'hooks.',
  'channels.',
  'email.',
  'calendar.',
  'payments.',
  'push.',
  'plugins.',
  'permissions.neverrun',
  'events.retention.',
  'sandbox.', 'safety.', 'a2a.', 'kanban.', 'bitbucket.', 'azdo.', 'projects.',
] as const;

/** Written by the service alone. */
const SERVICE_SETTINGS: ReadonlySet<string> = new Set([
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  LOCAL_EMBEDDINGS_REPLICATED_SETTING,
  DECISION_KEYS_SETTING,
  PROJECT_PLACES_SETTING,
]);

/** An empty cursor asks for the first page, like none. */
const OutboxPageInputSchema = z.object({
  limit: z.number().int().min(1).max(200).optional(),
  cursor: z.string().regex(/^(?:\d{1,16}\.\d{1,16})?$/).optional(),
}).optional();

function isAdminOnlySettingKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  if (normalized === 'owner.profilemarkdown' || normalized === 'session.overrides') return true;
  return ADMIN_ONLY_SETTING_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

const V3_FORBIDDEN_SYSTEM_ROOTS = new Set([
  '/', '/etc', '/usr', '/var', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/root',
  '/proc', '/sys', '/dev', '/run', '/System', '/Library', '/Applications', '/private',
  '/private/etc', '/private/var',
]);

const V3_FORBIDDEN_SYSTEM_PREFIXES = [
  '/etc/', '/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/boot/', '/proc/', '/sys/',
  '/dev/', '/System/', '/Library/', '/private/etc/', '/private/var/db/',
];

const V3_SENSITIVE_HOME_DIRS = new Set([
  '.ssh', '.aws', '.gnupg', '.gpg', '.kube', '.docker', '.npm', '.netrc',
  '.config', '.local', '.claude', '.codex', '.cursor', '.password-store', '.1password',
]);

function isPathEqualOrInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function validateV3ImportSourceDir(rawSourceDir: string, activeDataDir: string): string {
  const trimmed = rawSourceDir.trim();
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error('v3.import sourceDir must be an absolute path without NUL bytes');
  }
  const resolved = resolve(trimmed);
  let realResolved = resolved;
  try {
    const st = lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refused v3.import sourceDir "${resolved}": symlinks and non-directories are not permitted`);
    }
    realResolved = realpathSync(resolved);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw err;
    }
  }
  const homeResolved = resolve(homedir());
  let homeReal = homeResolved;
  try { homeReal = realpathSync(homeResolved); } catch { /* ignore */ }
  const tmpResolved = resolve(tmpdir());
  let tmpReal = tmpResolved;
  try { tmpReal = realpathSync(tmpResolved); } catch { /* ignore */ }
  const activeDataResolved = resolve(activeDataDir);
  let activeDataReal = activeDataResolved;
  try { activeDataReal = realpathSync(activeDataResolved); } catch { /* ignore */ }

  for (const candidate of [resolved, realResolved]) {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (
      V3_FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || V3_FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    ) {
      throw new Error(`Refused v3.import sourceDir "${resolved}": system paths are not permitted`);
    }
    if (norm === homeResolved || norm === homeReal || norm === tmpResolved || norm === tmpReal) {
      throw new Error(`Refused v3.import sourceDir "${resolved}": top-level home/tmp directory is not permitted`);
    }
    if (isPathEqualOrInside(activeDataResolved, norm) || isPathEqualOrInside(activeDataReal, norm)) {
      throw new Error(`Refused v3.import sourceDir "${resolved}": cannot import/archive active v4 data directory`);
    }
    for (const h of [homeResolved, homeReal]) {
      const relFromHome = relative(h, norm);
      if (relFromHome && !relFromHome.startsWith('..') && !isAbsolute(relFromHome)) {
        const firstSeg = relFromHome.split(/[\\/]/)[0] ?? '';
        if (V3_SENSITIVE_HOME_DIRS.has(firstSeg)) {
          throw new Error(`Refused v3.import sourceDir "${resolved}": sensitive home directory is not permitted`);
        }
        if (firstSeg === '.goodvibes') {
          const secondSeg = (relFromHome.split(/[\\/]/)[1] ?? '').toLowerCase();
          if (secondSeg === 'next' || (/^v\d+$/.test(secondSeg) && secondSeg !== 'v3')) {
            throw new Error(`Refused v3.import sourceDir "${resolved}": cannot target versioned ~/.goodvibes/${secondSeg} directory`);
          }
        }
      }
    }
  }
  return resolved;
}

export function registerSystemRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const {
    version: DAEMON_VERSION,
    dataDir,
    options,
    clockNow,
    managedPolicy,
    allowThirdPartyPlugins,
    daemonShutdownAbort,
    secrets,
    sink,
    policy,
    engine,
    registry,
    nativeDriver,
    fleet,
    exposure,
    bootRollback,
    autoUpdater,
    updates,
    live,
    auth,
    containment,
    activeDriverSessions,
    pausedFleetSessions,
    phoneCommandStore,
    pendingPhoneCommands,
    phoneCommandResults,
    failedBootModules,
    optInMap,
    moduleLifecycleLocks,
    secretValuesProvider,
    assertDriverAllowedByManagedPolicy,
    assertModuleAllowedByManagedPolicy,
    buildManagedPolicySummary,
    refreshJudgmentAndCalibration,
    reloadCalibrationIfDiskChanged,
    computeDecisionDrift,
    refreshEmbeddingProvidersAsync,
    updatePromptCacheWarming,
    updateTierModels,
    syncObservedFleetProcesses,
    notifySettingChanged,
    syncClusterSetting,
    syncClusterNeverRunRules,
    reconcileRelayReachability,
    getEnabledModules,
    createContainedOptInModule,
  } = daemon;

  /** Settings and permission rules as a device with limited rights gets them. */
  const withoutSecretsAndIdentity = <T>(value: T): T =>
    redactValue(value, 'log', buildDefaultExportRedactionContext({
      secretValues: secretValuesProvider(),
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    })) as T;

  ctx.registerRpc({
    method: 'calls.follow',
    riskClass: 'read',
    description: 'Tell a client what became of a call of its own: still under way, done with its answer, or unknown',
    inputSchema: z.object({
      callId: z.string().min(1).max(256),
      method: z.string().min(1).max(256),
      waitMs: z.number().int().min(0).max(30_000).optional(),
    }),
    handler: ({ callId, method, waitMs = 0 }) =>
      registry.followCall(toPrincipalIdempotencyScope(requestPrincipalStorage.getStore()), callId, method, waitMs),
  });

  ctx.registerRpc({
    method: 'calls.stop',
    riskClass: 'read',
    description: 'Stop a call of the same client that is under way, where its method can be stopped',
    inputSchema: z.object({ callId: z.string().min(1).max(256) }),
    handler: ({ callId }) => ({
      stopped: registry.stopCall(toPrincipalIdempotencyScope(requestPrincipalStorage.getStore()), callId),
    }),
  });

  ctx.registerRpc({
    method: 'shell.snapshot',
    riskClass: 'read',
    description: 'Fetch full materialized shell snapshot',
    inputSchema: z.object({}).optional(),
    handler: async () =>
      sanitizeSnapshotForPrincipal(
        await sink.getShellSnapshotAsync(),
        requestPrincipalStorage.getStore(),
        buildDefaultExportRedactionContext({
          profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
        }),
      ),
  });

  ctx.registerRpc({
    method: 'project.upsert',
    riskClass: 'admin',
    description: 'Add or update a workspace project',
    inputSchema: z.object({
      id: z.string().optional(),
      name: z.string().min(1),
      path: z.string().min(1),
      defaultBranch: z.string().optional(),
      /** Work starts in this folder: the project there already is for it, or for a folder above it, is used as it is. */
      orProjectAbove: z.boolean().optional(),
    }),
    handler: async (p) => {
      const path = validateWorkspacePath(p.path);
      const existing = p.orProjectAbove ? projectToStartIn(path, sink) : undefined;
      const { id, name, defaultBranch } = existing ?? p;
      const upserted = engine.upsertProject({
        name,
        path: existing?.path ?? path,
        ...(id !== undefined ? { id } : {}),
        ...(defaultBranch !== undefined ? { defaultBranch } : {}),
      });
      // Starting to work in a folder is not adding it again.
      if (!p.orProjectAbove) daemon.projectPlaces.take(path);
      discoverProjectSkills(daemon);
      return { ...upserted, ...(existing && !isSameFolder(existing.path, path) ? { startIn: path } : {}) };
    },
  });

  ctx.registerRpc({
    method: 'project.findSame',
    riskClass: 'read',
    description: 'Find the project that is the same as one on another of the user\'s machines, by its repository',
    inputSchema: z.object({ project: HandoffProjectSchema }),
    handler: async (p) => ({ projectId: (await findSameProject(daemon, p.project))?.id }),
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
      const root = containment.assertContainedInRegisteredProject(p.cwd, 'workspace.files');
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
          } else if (st.isFile() && !removeIfUnfinished(full)) {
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
    method: 'workspace.trust.status',
    riskClass: 'read',
    description: 'Check one-time workspace folder trust status (trusted, untrusted, or unknown), and whether there is such a folder on this computer',
    inputSchema: z.object({
      path: z.string().min(1),
      /** Work starts in this folder: it is about the project there already is for it, or for a folder above it. */
      orProjectAbove: z.boolean().optional(),
    }),
    handler: async (p) => {
      const folder = validateWorkspacePath(p.path);
      const resolvedPath = (p.orProjectAbove ? projectToStartIn(folder, sink)?.path : undefined) ?? folder;
      const status = sink.getWorkspaceTrust(resolvedPath);
      return {
        path: resolvedPath,
        status,
        trusted: status === 'trusted',
        exists: existsSync(folder),
        home: homedir(),
      };
    },
  });

  ctx.registerRpc({
    method: 'workspace.trust.set',
    riskClass: 'admin',
    description: 'Persist one-time workspace folder trust decision and activate or restrict its repo-local skills and the Git hooks on the user\'s commits',
    inputSchema: z.object({
      path: z.string().min(1),
      trusted: z.boolean(),
    }),
    handler: async (p) => {
      const resolvedPath = validateWorkspacePath(p.path);
      const record = sink.setWorkspaceTrust(resolvedPath, p.trusted);
      if (p.trusted) {
        if (daemon.projectPlaces.has(resolvedPath)) daemon.projectPlaces.take(resolvedPath);
        const promotedSkills = live.skillsRegistry?.approveWorkspaceRoot(record.path) ?? 0;
        if (live.skillsRegistry) {
          try {
            const sortedRoots = [
              ...new Set([
                ...sink.listProjects().map((pr) => resolve(pr.path)),
                projectFolderFor(sink, record.path),
              ]),
            ].sort((a, b) => a.localeCompare(b));
            live.skillsRegistry.autoDiscover({
              projectRoots: sortedRoots,
              dataDir,
            });
          } catch {
            // Auto-discovery is fail-safe and must not block trust confirmation
          }
        }
        return {
          ...record,
          status: 'trusted' as const,
          promotedSkills,
        };
      }
      const demotedSkills = live.skillsRegistry?.demoteWorkspaceRoot(record.path) ?? 0;
      return {
        ...record,
        status: 'untrusted' as const,
        demotedSkills,
      };
    },
  });

  ctx.registerRpc({
    method: 'workspace.trust.list',
    riskClass: 'read',
    description: 'List all workspace folders with recorded trust decisions',
    inputSchema: z.object({}).optional(),
    handler: async () => ({
      workspaces: sink.listTrustedWorkspaces(),
    }),
  });

  ctx.registerRpc({
    method: 'permissions.setMode',
    riskClass: 'admin',
    description: 'Set active permission mode (ask, jev-decides, plan, just-vibes, yolo)',
    inputSchema: z.object({ mode: PermissionModeSchema }),
    handler: async (p) => {
      const clampedMode = policy.clampPermissionMode(p.mode);
      const clampedAutonomy = policy.clampAutonomyLevel(permissionModeToAutonomyLevel(clampedMode));
      sink.setSetting('autonomy.level', clampedAutonomy);
      const mode = engine.setPermissionMode(clampedMode, clampedAutonomy);
      // Replies that run go on: GoodVibes' own agent has the new level from its next action, another program from its
      // next turn (turn-pipeline.ts).
      reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      notifySettingChanged('permissions.mode', clampedMode);
      notifySettingChanged('autonomy.level', clampedAutonomy);
      syncClusterSetting('permissions.mode', clampedMode);
      syncClusterSetting('autonomy.level', clampedAutonomy);
      return { mode };
    },
  });

  ctx.registerRpc({
    method: 'permissions.rules.list',
    riskClass: 'admin',
    description: 'List durable permission allow/deny rules',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = requestPrincipalStorage.getStore();
      const raw = { rules: policy.listRules() };
      return isRestrictedDevicePrincipal(caller) ? withoutSecretsAndIdentity(raw) : raw;
    },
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
        ...(!p.commandPrefix && !p.pathPrefix
          ? { covers: p.toolName.trim() === '*' ? 'every tool' : `every use of ${p.toolName.trim()}` }
          : {}),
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
    riskClass: 'admin',
    description: 'List owner never-run hard-deny shell patterns (enforced even in YOLO mode)',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = requestPrincipalStorage.getStore();
      const raw = { patterns: policy.listNeverRunPatterns() };
      return isRestrictedDevicePrincipal(caller) ? withoutSecretsAndIdentity(raw) : raw;
    },
  });

  ctx.registerRpc({
    method: 'permissions.neverRun.add',
    riskClass: 'admin',
    description: 'Add an owner never-run hard-deny shell pattern (enforced even in YOLO mode)',
    inputSchema: z.object({ pattern: z.string().trim().min(1).max(200), label: z.string().trim().max(120).optional() }),
    handler: async (p) => {
      const added = policy.addNeverRunPattern({ pattern: p.pattern, ...(p.label ? { label: p.label } : {}) });
      sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
      syncClusterNeverRunRules();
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
      if (removed) {
        sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
        syncClusterNeverRunRules();
      }
      return { removed, patterns: policy.listNeverRunPatterns() };
    },
  });

  ctx.registerRpc({
    method: 'exposure.list',
    riskClass: 'read',
    description: 'List untrusted external-content exposures recorded for a session',
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      if (caller?.sessionId && caller.sessionId !== p.sessionId) {
        throw new Error(`Forbidden: continuation token is scoped to session "${caller.sessionId}" and cannot access session "${p.sessionId}"`);
      }
      assertPrincipalCanAccessSession(caller, sink.getSession(p.sessionId), 'inspect exposure for session');
      return cleanRpcOutputForPrincipal(
        { sessionId: p.sessionId, exposures: exposure.get(p.sessionId) },
        caller,
        buildDefaultExportRedactionContext({ profileValues: live.ownerProfileStore?.exportMaskValues() ?? [] }),
      );
    },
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
    riskClass: 'admin',
    description: 'Inspect configured System One / Jev decision model target and local calibration status',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      await reloadCalibrationIfDiskChanged().catch(() => false);
      const record = live.currentDecisionTarget
        ? findLocalCalibrationRecord(dataDir, [{ endpoint: live.currentDecisionTarget.endpoint, model: live.currentDecisionTarget.model }])
        : null;
      return {
        configured: Boolean(live.currentDecisionTarget),
        target: live.currentDecisionTarget ?? null,
        calibrated: Boolean(record),
        calibrationRecord: record,
        gateBatteryCount: gateRegistry.list().length,
        platformBatteryCount: platformDecisionRegistry.list().length,
      };
    },
  });

  ctx.registerRpc({
    method: 'calibration.reload',
    riskClass: 'admin',
    description: 'Reload System One / Jev calibration files from disk into the live PolicyGate without restarting the daemon',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      await refreshJudgmentAndCalibration();
      const record = live.currentDecisionTarget
        ? findLocalCalibrationRecord(dataDir, [{ endpoint: live.currentDecisionTarget.endpoint, model: live.currentDecisionTarget.model }])
        : null;
      return {
        ok: true,
        configured: Boolean(live.currentDecisionTarget),
        target: live.currentDecisionTarget ?? null,
        calibrated: Boolean(record),
        calibrationRecord: record,
      };
    },
  });

  ctx.registerRpc({
    method: 'decision.drift',
    riskClass: 'read',
    description: 'Summarize recent System One decision log entries and owner override rates',
    inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
    handler: async (p) => computeDecisionDrift(p?.limit ?? 100),
  });

  const buildAutonomyFallbackMeta = (configuredLevel: AutonomyLevel) => {
    const failure = policy.whyModelFails();
    const failing = failure !== undefined;
    const why = failure === undefined ? 'No decision model is set'
      : failure === 'no-credential' ? "There is no key for the decision model's server"
        : failure === 'key-refused' ? "The decision model's server refuses its key"
          : 'The decision model does not answer';
    const decisionModelAvailable = Boolean(live.currentJudgmentPort) && !failing;
    const withoutModel = (configuredLevel === 'medium' || configuredLevel === 'high') && !decisionModelAvailable;
    // An organisation's limit below Max keeps these levels from running things unasked.
    const levelWithoutModel = policy.clampPermissionMode('just-vibes') === 'just-vibes' ? 'max' : 'low';
    return {
      configuredLevel,
      effectiveLevel: withoutModel ? levelWithoutModel : configuredLevel,
      decisionModelAvailable,
      /** Only while a model that is set does not answer: having none set needs no warning. */
      fallbackActive: withoutModel && failing,
      /** Given at every level: where the level is chosen it says what Medium and High would do. */
      ...(decisionModelAvailable
        ? {}
        : { fallbackReason: `${why}, so Medium and High act like ${levelWithoutModel === 'max' ? 'Max' : 'Low'}.` }),
    };
  };

  ctx.registerRpc({
    method: 'autonomy.get',
    riskClass: 'read',
    description: 'Get the active Autonomy Slider level (off|low|medium|high|max|yolo) and full slider specification',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const saved = sink.getSetting<unknown>('autonomy.level', null);
      const rawMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
      const mode = policy.clampPermissionMode(rawMode);
      const rawLevel: AutonomyLevel =
        typeof saved === 'string' && AutonomyLevelSchema.safeParse(saved).success
          ? (saved as AutonomyLevel)
          : permissionModeToAutonomyLevel(rawMode);
      const level = policy.clampAutonomyLevel(rawLevel);
      const fallbackMeta = buildAutonomyFallbackMeta(level);
      return {
        level,
        ...fallbackMeta,
        spec: getAutonomyLevelSpec(level),
        effectiveSpec: getAutonomyLevelSpec(fallbackMeta.effectiveLevel),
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
      const clampedLevel = policy.clampAutonomyLevel(parsed);
      const spec = getAutonomyLevelSpec(clampedLevel);
      const clampedMode = policy.clampPermissionMode(spec.permissionMode);
      engine.setPermissionMode(clampedMode, clampedLevel);
      reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      notifySettingChanged('autonomy.level', clampedLevel);
      notifySettingChanged('permissions.mode', clampedMode);
      syncClusterSetting('autonomy.level', clampedLevel);
      syncClusterSetting('permissions.mode', clampedMode);
      const fallbackMeta = buildAutonomyFallbackMeta(clampedLevel);
      return {
        ok: true,
        level: clampedLevel,
        ...fallbackMeta,
        spec,
        effectiveSpec: getAutonomyLevelSpec(fallbackMeta.effectiveLevel),
        permissionMode: clampedMode,
      };
    },
  });

  ctx.registerRpc({
    method: 'outbox.listUnknown',
    riskClass: 'admin',
    description: 'List process-bound outbox rows left in unknown state after an unclean daemon restart, page by page',
    inputSchema: OutboxPageInputSchema,
    handler: async (p) => sink.pageOfOutbox('unknown', p?.limit, p?.cursor),
  });

  ctx.registerRpc({
    method: 'outbox.resolveUnknown',
    riskClass: 'admin',
    description: 'Resolve an unknown outbox row by re-queuing or abandoning it',
    inputSchema: z.object({
      id: z.number().int().positive(),
      resolution: z.enum(['requeue', 'abandon']),
    }),
    handler: async (p) => ({
      ok: engine.resolveUnknownOutboxRow(p.id, p.resolution),
      id: p.id,
      resolution: p.resolution,
    }),
  });

  ctx.registerRpc({
    method: 'phone.dispatch',
    riskClass: 'admin',
    description: 'Dispatch a command to a paired phone node and wait for or track its result',
    inputSchema: z.object({
      deviceId: z.string().min(1),
      command: z.string().min(1).max(128),
      args: z.record(z.string(), z.unknown()).optional(),
      timeoutMs: z.number().int().min(250).max(60_000).optional(),
      awaitResult: z.boolean().optional(),
    }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      if (caller && !isAdminPrincipal(caller)) {
        throw new Error('Forbidden: requires admin scope to dispatch phone commands');
      }
      const createdAt = clockNow();
      const commandId = `phcmd_${createdAt.toString(36)}_${randomBytes(4).toString('hex')}`;
      const timeoutMs = p.timeoutMs ?? 15_000;
      const expiresAtMs = createdAt + timeoutMs;
      phoneCommandStore.insertPending({
        commandId,
        deviceId: p.deviceId,
        command: p.command,
        ...(p.args ? { args: p.args } : {}),
        issuedAtMs: createdAt,
        expiresAtMs,
      });
      if (live.remoteAccessService) {
        void live.remoteAccessService.dispatchPush({
          deviceId: p.deviceId,
          title: `Phone command: ${p.command}`,
          body: `Command ${p.command} dispatched to ${p.deviceId}`,
          data: {
            kind: 'phone.command',
            commandId,
            deviceId: p.deviceId,
            command: p.command,
            ...(p.args ? { args: p.args } : {}),
            issuedAtMs: createdAt,
            expiresAtMs,
          },
        }).catch(() => {});
      }
      const resultPromise = new Promise<PhoneCommandResultRecord>((resolveCmd) => {
        const timer = setTimeout(() => {
          pendingPhoneCommands.delete(commandId);
          const timedOutAt = clockNow();
          if (!live.daemonStopped && !sink.isClosed()) {
            try {
              phoneCommandStore.markExpired(commandId, timedOutAt);
            } catch {
              // ignore if DB closed during shutdown
            }
          }
          resolveCmd({
            commandId,
            deviceId: p.deviceId,
            command: p.command,
            ok: false,
            error: NO_PHONE_ANSWER,
            completedAt: timedOutAt,
          });
        }, timeoutMs);
        unrefTimer(timer);
        pendingPhoneCommands.set(commandId, {
          commandId,
          deviceId: p.deviceId,
          command: p.command,
          ...(p.args ? { args: p.args } : {}),
          createdAt,
          resolve: resolveCmd,
          timer,
        });
      });
      // Immediately deliver live `phone.command` over connected WS & SSE streams targeting this device (and owner)
      auth.broadcastCustomEvent(
        {
          type: 'phone.command',
          event: 'phone.command',
          commandId,
          deviceId: p.deviceId,
          command: p.command,
          ...(p.args ? { args: p.args } : {}),
          issuedAtMs: createdAt,
          expiresAtMs,
          createdAt,
        },
        { targetDeviceId: p.deviceId },
      );
      if (p.awaitResult) {
        const res = await resultPromise;
        return { dispatched: true, ...res };
      }
      return {
        dispatched: true,
        event: 'phone.command',
        commandId,
        deviceId: p.deviceId,
        command: p.command,
        ...(p.args ? { args: p.args } : {}),
        issuedAtMs: createdAt,
        expiresAtMs,
        createdAt,
      };
    },
  });

  const assertPhoneCommandCaller = (caller: ReturnType<typeof requestPrincipalStorage.getStore>, action: string): void => {
    if (caller && (caller.kind === 'guest' || (caller.kind === 'user' && !isAdminPrincipal(caller)))) {
      throw new Error(`Forbidden: principal cannot ${action}`);
    }
  };

  ctx.registerRpc({
    method: 'phone.pendingCommands',
    riskClass: 'read',
    description: 'List pending commands dispatched to a phone node',
    inputSchema: z.object({ deviceId: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      assertPhoneCommandCaller(caller, 'list pending phone commands');
      const targetDeviceId = caller?.kind === 'device' ? caller.deviceId : p?.deviceId;
      const commands = phoneCommandStore.listPending(targetDeviceId, clockNow()).map((c) => ({
        event: 'phone.command' as const,
        commandId: c.commandId,
        deviceId: c.deviceId,
        command: c.command,
        ...(c.args ? { args: c.args } : {}),
        issuedAtMs: c.issuedAtMs,
        expiresAtMs: c.expiresAtMs,
        createdAt: c.issuedAtMs,
      }));
      return { commands };
    },
  });

  ctx.registerRpc({
    method: 'phone.commands.list',
    riskClass: 'read',
    description: 'List persisted phone node commands (pending, completed, failed, or expired)',
    inputSchema: z.object({
      deviceId: z.string().min(1).optional(),
      status: z.enum(['pending', 'completed', 'failed', 'expired']).optional(),
      limit: z.number().int().min(1).max(256).optional(),
    }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      assertPhoneCommandCaller(caller, 'list phone commands');
      const targetDeviceId = caller?.kind === 'device' ? caller.deviceId : p?.deviceId;
      const commands = phoneCommandStore.list(
        {
          ...(targetDeviceId ? { deviceId: targetDeviceId } : {}),
          ...(p?.status ? { status: p.status } : {}),
          ...(p?.limit !== undefined ? { limit: p.limit } : {}),
        },
        clockNow(),
      );
      return { commands };
    },
  });

  const handlePhoneCommandResult = async (p: {
    readonly commandId: string;
    readonly ok: boolean;
    readonly output?: unknown;
    readonly error?: string | undefined;
    readonly deviceId?: string | undefined;
  }) => {
    const caller = requestPrincipalStorage.getStore();
    assertPhoneCommandCaller(caller, 'report phone command results');
    const nowMs = clockNow();
    const pending = pendingPhoneCommands.get(p.commandId);
    const stored = phoneCommandStore.get(p.commandId, nowMs);
    if (!pending && !stored) {
      throw new Error(`Unknown phone command "${p.commandId}"`);
    }
    const trackedOwnerDeviceId = pending?.deviceId ?? stored!.deviceId;
    if (caller?.kind === 'device') {
      if (isPeerPrincipal(caller)) {
        throw new Error(`Forbidden: peer link "${caller.deviceId}" cannot report phone command results`);
      }
      if (trackedOwnerDeviceId !== caller.deviceId) {
        throw new Error(`Forbidden: device "${caller.deviceId}" cannot report result for command owned by "${trackedOwnerDeviceId}"`);
      }
      if (p.deviceId !== undefined && p.deviceId !== caller.deviceId) {
        throw new Error(`Forbidden: device "${caller.deviceId}" cannot report command result as device "${p.deviceId}"`);
      }
    }
    if (stored && stored.status !== 'pending') {
      throw new Error(lateAnswerLine(stored.status));
    }
    const ownerDeviceId = caller?.kind === 'device'
      ? caller.deviceId
      : trackedOwnerDeviceId;
    const persisted = phoneCommandStore.recordResult({
      commandId: p.commandId,
      deviceId: ownerDeviceId,
      command: pending?.command ?? stored!.command,
      ok: p.ok,
      ...(p.output !== undefined ? { output: p.output } : {}),
      ...(p.error !== undefined ? { error: p.error } : {}),
      completedAt: nowMs,
    });
    const record: PhoneCommandResultRecord = persisted.record;
    if (pending) {
      clearTimeout(pending.timer);
      pendingPhoneCommands.delete(p.commandId);
      pending.resolve(record);
    }
    phoneCommandResults.push(record);
    while (phoneCommandResults.length > 128) {
      phoneCommandResults.shift();
    }
    return { ok: true, resolved: Boolean(pending) || persisted.resolvedPending, result: record };
  };

  ctx.registerRpc({
    method: 'phone.commandResult',
    riskClass: 'write',
    description: 'Report the execution result of a dispatched phone node command',
    inputSchema: z.object({
      commandId: z.string().min(1),
      ok: z.boolean(),
      output: z.unknown().optional(),
      error: z.string().optional(),
      deviceId: z.string().min(1).optional(),
    }),
    handler: handlePhoneCommandResult,
  });

  ctx.registerRpc({
    method: 'phone.result',
    riskClass: 'write',
    description: 'Report the execution result of a dispatched phone node command',
    inputSchema: z.object({
      commandId: z.string().min(1),
      ok: z.boolean(),
      output: z.unknown().optional(),
      error: z.string().optional(),
      deviceId: z.string().min(1).optional(),
    }),
    handler: handlePhoneCommandResult,
  });

  ctx.registerRpc({
    method: 'device.commandResult',
    riskClass: 'write',
    description: 'Report the execution result of a dispatched device/phone node command',
    inputSchema: z.object({
      commandId: z.string().min(1),
      ok: z.boolean(),
      output: z.unknown().optional(),
      error: z.string().optional(),
      deviceId: z.string().min(1).optional(),
    }),
    handler: handlePhoneCommandResult,
  });

  ctx.registerRpc({
    method: 'settings.get',
    riskClass: 'read',
    description: 'Read a daemon setting',
    inputSchema: z.object({ key: z.string().min(1) }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const restricted = isRestrictedDevicePrincipal(caller);
      if (isAdminOnlySettingKey(p.key) && restricted) {
        const callerId = caller?.kind === 'device' ? caller.deviceId : caller?.kind === 'user' ? caller.userId : caller?.kind === 'guest' ? caller.shareId : 'unknown';
        throw new Error(`Forbidden: restricted principal "${callerId}" cannot read restricted setting "${p.key}"`);
      }
      const rawValue = sink.getSetting<unknown>(p.key, null);
      return {
        key: p.key,
        exists: sink.hasSetting(p.key),
        value: restricted ? withoutSecretsAndIdentity(rawValue) : rawValue,
      };
    },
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
      if (p.key.startsWith('session.overrides.')) {
        throw new Error('session.overrides.* must be updated via session.setOverrides');
      }
      if (p.key.startsWith(SESSION_CEILING_SETTING_PREFIX)) {
        throw new Error('session.ceiling.* is daemon-managed and cannot be deleted directly');
      }
      if (SERVICE_SETTINGS.has(p.key)) {
        throw new Error(`${p.key} is daemon-managed and cannot be deleted directly`);
      }
      if (p.key === 'modules.enabled') {
        let remoteAccessDisabled = false;
        const hadSetting = sink.hasSetting('modules.enabled');
        try {
          for (const modId of optInMap.keys()) {
            if (!registry.has(modId)) {
              failedBootModules.delete(modId);
              continue;
            }
            await withKeyedLock(moduleLifecycleLocks, modId, async () => {
              if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                throw new Error('Daemon is shutting down');
              }
              if (registry.has(modId)) {
                await registry.unregister(modId);
                failedBootModules.delete(modId);
                if (modId === 'mod-remote-access') remoteAccessDisabled = true;
              }
            });
          }
        } catch (err) {
          if (!live.daemonStopped && !sink.isClosed()) {
            const remainingEnabled = [...optInMap.keys()].filter((modId) => registry.has(modId));
            if (remainingEnabled.length > 0) {
              sink.setSetting('modules.enabled', remainingEnabled);
              notifySettingChanged('modules.enabled', remainingEnabled);
              syncClusterSetting('modules.enabled', remainingEnabled);
            } else {
              sink.deleteSetting('modules.enabled');
              notifySettingChanged('modules.enabled', undefined);
              syncClusterSetting('modules.enabled', undefined);
            }
            if (remoteAccessDisabled) {
              await reconcileRelayReachability().catch(() => {});
            }
            sink.commit([{
              event: {
                type: 'settings.updated',
                permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
                autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
                defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
                providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
              },
            }]);
          }
          throw err;
        }
        const deleted = sink.deleteSetting('modules.enabled') || hadSetting;
        if (remoteAccessDisabled) {
          await reconcileRelayReachability();
        }
        notifySettingChanged('modules.enabled', undefined);
        syncClusterSetting('modules.enabled', undefined);
        sink.commit([{
          event: {
            type: 'settings.updated',
            permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
            autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
            defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
            providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
          },
        }]);
        return { ok: true, deleted };
      }
      const deleted = sink.deleteSetting(p.key);
      if (p.key === 'permissions.mode') {
        sink.deleteSetting('autonomy.level');
      } else if (p.key === 'autonomy.level') {
        sink.deleteSetting('permissions.mode');
      }
      if (p.key === 'permissions.mode' || p.key === 'autonomy.level') {
        reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      }
      if (p.key === 'update.releasesUrl') {
        if (autoUpdater.isEnabled()) {
          autoUpdater.start();
        } else {
          autoUpdater.pause();
        }
      }
      if (p.key.startsWith('decision.')) {
        await refreshJudgmentAndCalibration();
      }
      if (p.key.startsWith('embeddings.')) {
        if (p.key === 'embeddings.provider' || p.key === 'embeddings.baseUrl') {
          sink.deleteSetting(LOCAL_EMBEDDINGS_REPLICATED_SETTING);
        }
        await refreshEmbeddingProvidersAsync();
      }
      if (p.key.startsWith('promptCache.warming.')) {
        updatePromptCacheWarming();
      }
      if (p.key === 'routing.tierModels') updateTierModels();
      if (p.key.startsWith('events.retention.')) applyEventRetentionPolicyFromSettings(sink, dataDir, secretValuesProvider);
      notifySettingChanged(p.key, undefined);
      syncClusterSetting(p.key, undefined);
      if (p.key === 'permissions.mode') {
        notifySettingChanged('autonomy.level', undefined);
        syncClusterSetting('autonomy.level', undefined);
      } else if (p.key === 'autonomy.level') {
        notifySettingChanged('permissions.mode', undefined);
        syncClusterSetting('permissions.mode', undefined);
      }
      if (p.key.startsWith('remote.relay')) {
        await reconcileRelayReachability();
      }
      const effectivePermMode = policy.clampPermissionMode(
        sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
      );
      const effectiveAutonomy = policy.clampAutonomyLevel(sink.getAutonomyLevel());
      sink.commit([{
        event: {
          type: 'settings.updated',
          permissionMode: effectivePermMode,
          autonomyLevel: effectiveAutonomy,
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
      if (p.key === 'modules.enabled') {
        if (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string')) {
          throw new Error('modules.enabled must be an array of module IDs');
        }
        const desiredList: string[] = [];
        for (const modId of p.value) {
          if (!optInMap.has(modId)) {
            throw new Error(`Unknown opt-in module: ${modId}`);
          }
          assertModuleAllowedByManagedPolicy(modId);
          if (!desiredList.includes(modId)) desiredList.push(modId);
        }
        const desiredSet = new Set(desiredList);
        let remoteAccessToggled = false;
        let loopErr: unknown;
        try {
          for (const [modId, entry] of optInMap.entries()) {
            const wantEnabled = desiredSet.has(modId);
            if (wantEnabled === registry.has(modId)) {
              if (!wantEnabled) failedBootModules.delete(modId);
              continue;
            }
            await withKeyedLock(moduleLifecycleLocks, modId, async () => {
              if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                throw new Error('Daemon is shutting down');
              }
              if (wantEnabled) {
                assertModuleAllowedByManagedPolicy(modId);
                await registry.ensureRegistered(modId, () => createContainedOptInModule(entry));
                if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                  await registry.unregister(modId).catch(() => {});
                  throw new Error('Daemon is shutting down');
                }
                failedBootModules.delete(modId);
              } else {
                await registry.unregister(modId);
                failedBootModules.delete(modId);
              }
              if (modId === 'mod-remote-access') remoteAccessToggled = true;
            });
          }
        } catch (err) {
          loopErr = err;
        }
        if (!live.daemonStopped && !sink.isClosed()) {
          // One that did not start before and still doesn't was not switched off by that.
          const effectiveEnabled = [...optInMap.keys()].filter((modId) => registry.has(modId) || (desiredSet.has(modId) && failedBootModules.has(modId)));
          sink.setSetting('modules.enabled', effectiveEnabled);
          notifySettingChanged('modules.enabled', effectiveEnabled);
          syncClusterSetting('modules.enabled', effectiveEnabled);
          if (remoteAccessToggled) {
            if (loopErr !== undefined) {
              await reconcileRelayReachability().catch(() => {});
            } else {
              await reconcileRelayReachability();
            }
          }
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
              autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
        }
        if (loopErr !== undefined) {
          throw loopErr;
        }
        return { ok: true };
      }
      if (p.key === 'decision.fallbacks') {
        if (!Array.isArray(p.value)) {
          throw new Error('decision.fallbacks must be an array of fallback target objects');
        }
        for (const item of p.value) {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error('Each decision.fallbacks entry must be an object');
          }
          const rec = item as Record<string, unknown>;
          if (rec['secretKey'] !== undefined) {
            if (typeof rec['secretKey'] !== 'string' || !isAllowedDecisionSecretKey(rec['secretKey'])) {
              throw new Error(
                `Disallowed secretKey "${String(rec['secretKey'])}" in decision.fallbacks: only decision/judgment and built-in LLM provider API keys are permitted`,
              );
            }
          }
        }
      }
      if (p.key === 'decision.secretKey') {
        if (typeof p.value !== 'string' || !isAllowedDecisionSecretKey(p.value)) {
          throw new Error(
            `Disallowed decision.secretKey "${String(p.value)}": only decision/judgment and built-in LLM provider API keys are permitted`,
          );
        }
      }
      if (p.key === 'embeddings.secretKey') {
        if (typeof p.value !== 'string' || !isAllowedEmbeddingsSecretKey(p.value)) {
          throw new Error(
            `Disallowed embeddings.secretKey "${String(p.value)}": only embeddings/decision/LLM provider API keys are permitted`,
          );
        }
      }
      if (p.key === 'autonomy.level') {
        const parsed = typeof p.value === 'string' ? parseAutonomyLevel(p.value) : undefined;
        if (!parsed) throw new Error('autonomy.level must be one of off, low, medium, high, max, yolo');
        const clampedLevel = policy.clampAutonomyLevel(parsed);
        const clampedMode = policy.clampPermissionMode(autonomyLevelToPermissionMode(clampedLevel));
        engine.setPermissionMode(clampedMode, clampedLevel);
        reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
        notifySettingChanged(p.key, clampedLevel);
        notifySettingChanged('permissions.mode', clampedMode);
        syncClusterSetting(p.key, clampedLevel);
        syncClusterSetting('permissions.mode', clampedMode);
        return { ok: true };
      }
      if (p.key === 'permissions.mode') {
        const parsed = PermissionModeSchema.safeParse(p.value);
        if (!parsed.success) throw new Error('permissions.mode must be one of ask, jev-decides, plan, just-vibes, yolo');
        const clampedMode = policy.clampPermissionMode(parsed.data);
        const clampedAutonomy = policy.clampAutonomyLevel(permissionModeToAutonomyLevel(clampedMode));
        sink.setSetting('autonomy.level', clampedAutonomy);
        engine.setPermissionMode(clampedMode, clampedAutonomy);
        reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
        notifySettingChanged(p.key, clampedMode);
        notifySettingChanged('autonomy.level', clampedAutonomy);
        syncClusterSetting(p.key, clampedMode);
        syncClusterSetting('autonomy.level', clampedAutonomy);
        return { ok: true };
      }
      if (p.key === 'drivers.default') {
        const parsed = DriverIdSchema.safeParse(p.value);
        if (!parsed.success) throw new Error('Invalid drivers.default driver ID');
        assertDriverAllowedByManagedPolicy(parsed.data);
        engine.setDefaultDriver(parsed.data);
        notifySettingChanged(p.key, parsed.data);
        syncClusterSetting(p.key, parsed.data);
        return { ok: true };
      }
      let valueToStore: unknown = p.value;
      if (p.key === 'drivers.providers') {
        if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) {
          throw new Error('drivers.providers must be a map of provider -> driverId');
        }
        const canonicalMap: Record<string, DriverId> = {};
        for (const [prov, val] of Object.entries(p.value as Record<string, unknown>)) {
          const parsed = DriverIdSchema.safeParse(val);
          if (!parsed.success) throw new Error(`Invalid driverId for provider "${prov}"`);
          assertDriverAllowedByManagedPolicy(parsed.data);
          const canonical = assertProviderDriverCompatible(prov, parsed.data);
          canonicalMap[canonical] = parsed.data;
        }
        valueToStore = canonicalMap;
      }
      if (p.key === 'permissions.neverRun') {
        throw new Error('Use permissions.neverRun.add / permissions.neverRun.remove to modify never-run patterns');
      }
      if (p.key === 'model.default' || isProgramChoiceKey(p.key)) {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error(`${p.key} must be a string or null`);
        }
        const nextDefault = engine.setDefaultModel(p.value, p.key);
        notifySettingChanged(p.key, nextDefault);
        syncClusterSetting(p.key, nextDefault);
        return { ok: true };
      }
      if ([...PROGRAM_SWITCHES, ...USAGE_SWITCHES, SCHEDULES_AND_WATCHERS].some((option) => option.key === p.key) && p.value !== null && typeof p.value !== 'boolean') {
        throw new Error(`${p.key} must be true or false`);
      }
      if (p.key === HISTORY_AS_TEXT.key && p.value !== null && !isHistoryTokens(p.value)) {
        throw new Error(`${p.key} must be a whole number from ${HISTORY_AS_TEXT.least} to ${HISTORY_AS_TEXT.most}`);
      }
      if (p.key === 'model.reasoningEffort') {
        const parsed = ReasoningEffortSchema.safeParse(p.value);
        if (!parsed.success) throw new Error('model.reasoningEffort must be one of none, low, medium, high, max');
      }
      if (p.key === 'agent.maxToolRounds') {
        if (p.value === null) {
          valueToStore = null;
        } else {
          const parsed = typeof p.value === 'number'
            ? p.value
            : (typeof p.value === 'string' && /^\d+$/.test(p.value.trim()) ? Number(p.value.trim()) : Number.NaN);
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new Error('The tool rounds in a reply are a whole number, or 0 for as many as it needs.');
          }
          valueToStore = parsed;
        }
      }
      if (p.key === PURCHASE_WAIT.key && p.value !== null) {
        const minutes = typeof p.value === 'string' && p.value.trim() ? Number(p.value) : p.value;
        if (!isPurchaseWait(minutes)) throw new Error(`${p.key} must be a number of minutes, up to ${PURCHASE_WAIT.max}`);
        valueToStore = minutes;
      }
      if (p.key === 'decision.baseUrl' || p.key === 'decision.lowStakesBaseUrl' || p.key === 'embeddings.baseUrl') {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error(`${p.key} must be a string or null`);
        }
        if (typeof p.value === 'string' && p.value.trim()) {
          await assertSafeServiceBaseUrlResolved(p.value.trim(), p.key, ONLY_TO_SAVE);
        }
      }
      if (p.key === 'decision.model') {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error('decision.model must be a string or null');
        }
      }
      if (p.key === 'decision.fallbacks') {
        if (!Array.isArray(p.value)) throw new Error('decision.fallbacks must be an array');
        const addresses = p.value.map((entry: unknown): string => {
          if (!entry || typeof entry !== 'object' || typeof (entry as Record<string, unknown>)['baseUrl'] !== 'string') {
            throw new Error('Each decision.fallbacks entry must include a string baseUrl');
          }
          return ((entry as Record<string, unknown>)['baseUrl'] as string).trim();
        });
        await Promise.all(addresses.map((address) => assertSafeServiceBaseUrlResolved(address, 'decision.fallbacks[].baseUrl', ONLY_TO_SAVE)));
      }
      if (p.key.startsWith('session.overrides.')) {
        throw new Error('session.overrides.* must be updated via session.setOverrides');
      }
      if (p.key.startsWith(SESSION_CEILING_SETTING_PREFIX)) {
        throw new Error('session.ceiling.* is daemon-managed and cannot be modified directly');
      }
      if (SERVICE_SETTINGS.has(p.key)) {
        throw new Error(`${p.key} is daemon-managed and cannot be modified directly`);
      }
      if (p.key === 'embeddings.allowInsecureHttpApiKey' && typeof p.value !== 'boolean') {
        throw new Error('embeddings.allowInsecureHttpApiKey must be a boolean');
      }
      if (p.key === 'embeddings.apiKeyOrigin') {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error('embeddings.apiKeyOrigin must be a string or null');
        }
        if (typeof p.value === 'string' && p.value.trim()) {
          const safeOriginUrl = await assertSafeServiceBaseUrlResolved(p.value.trim(), 'embeddings.apiKeyOrigin', ONLY_TO_SAVE);
          valueToStore = new URL(safeOriginUrl).origin;
        }
      }
      if (p.key === 'embeddings.apiKeyProvider') {
        if (
          p.value !== null
          && p.value !== 'openai'
          && p.value !== 'openai-compatible'
          && p.value !== 'gemini'
          && p.value !== 'mistral'
        ) {
          throw new Error('embeddings.apiKeyProvider must be one of openai, openai-compatible, gemini, mistral, or null');
        }
      }
      if (p.key === 'remote.trustProxy' && typeof p.value !== 'boolean') {
        throw new Error('remote.trustProxy must be a boolean');
      }
      if (p.key === 'remote.relayEnabled') {
        if (typeof p.value !== 'boolean') {
          throw new Error('remote.relayEnabled must be a boolean');
        }
        if (p.value === true && managedPolicy?.limits?.allowRemoteAccess === false) {
          throw new Error(
            `Managed policy (${managedPolicy.organization}) prohibits remote access; cannot enable remote relay.`,
          );
        }
      }
      if (p.key === 'remote.relayLabel' && p.value !== null && typeof p.value !== 'string') {
        throw new Error('remote.relayLabel must be a string or null');
      }
      if (p.key === 'remote.relayUrl') {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error('remote.relayUrl must be a string or null');
        }
        if (typeof p.value === 'string' && p.value.trim()) {
          validateRelayUrl(p.value.trim(), { allowLoopback: options.relayAllowLoopback === true });
        }
      }
      if (p.key === 'remote.stepUpRpId' && p.value !== null && typeof p.value !== 'string') {
        throw new Error('remote.stepUpRpId must be a string or null');
      }
      if (p.key === 'remote.requireStepUpForMutations') {
        if (typeof p.value !== 'boolean') {
          throw new Error('remote.requireStepUpForMutations must be a boolean');
        }
        if (p.value === true) {
          if (!live.remoteAccessService) {
            throw new Error('Refused enabling remote.requireStepUpForMutations while mod-remote-access is disabled.');
          }
          const admission = live.remoteAccessService.stepUp.admitStepUpRequirement(true);
          if (!admission.admitted) {
            throw new Error(admission.reason);
          }
        }
      }
      if (p.key === 'remote.allowedOrigins') {
        if (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string')) {
          throw new Error('remote.allowedOrigins must be an array of origin strings');
        }
        for (const entry of p.value) {
          if (!isValidWildcardOriginPattern(entry)) {
            throw new Error(`Overbroad wildcard origin refused: "${entry}"`);
          }
        }
      }
      if (p.key === TUNNEL_HOSTNAME_SETTING) {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error(`${TUNNEL_HOSTNAME_SETTING} must be a string or null`);
        }
        valueToStore = p.value?.trim() ? parseTunnelHostname(p.value) : null;
        if (valueToStore !== null && managedPolicy?.limits?.allowRemoteAccess === false) {
          throw new Error(`Managed policy (${managedPolicy.organization}) prohibits remote access; cannot open GoodVibes to a tunnel.`);
        }
      }
      if (p.key === 'safety.sandbox' && typeof p.value !== 'boolean') {
        throw new Error('safety.sandbox must be a boolean');
      }
      if (p.key === 'update.releasesUrl') {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error('update.releasesUrl must be a string or null');
        }
        if (typeof p.value === 'string' && p.value.trim()) {
          await assertSafePublicHttpsUrlResolved(p.value.trim(), ONLY_TO_SAVE.dnsLookupFn, ONLY_TO_SAVE);
        }
      }
      if (
        (p.key === 'power.keepAwake'
          || p.key === 'power.allowOnBattery'
          || p.key === 'power.inhibitWhileWorking'
          || p.key === 'power.remoteEnabled')
        && typeof p.value !== 'boolean'
      ) {
        throw new Error(`${p.key} must be a boolean`);
      }
      if (
        p.key === 'power.mode'
        && p.value !== 'off'
        && p.value !== 'while-active'
        && p.value !== 'always-while-remote-enabled'
        && p.value !== 'manual'
      ) {
        throw new Error('power.mode must be one of off, while-active, always-while-remote-enabled, manual');
      }
      if (
        p.key === 'power.workInhibitMaxMinutes'
        && (typeof p.value !== 'number' || !Number.isInteger(p.value) || p.value < 1 || p.value > 1440)
      ) {
        throw new Error('power.workInhibitMaxMinutes must be a finite integer between 1 and 1440');
      }
      if (
        (p.key === 'power.defaultLeaseTtlMs' || p.key === 'power.maxLeaseTtlMs')
        && (typeof p.value !== 'number' || !Number.isInteger(p.value) || p.value < 1_000 || p.value > 86_400_000)
      ) {
        throw new Error(`${p.key} must be a finite integer between 1000 and 86400000`);
      }
      if (p.key === 'power.inhibitMode' && p.value !== 'block' && p.value !== 'delay') {
        throw new Error('power.inhibitMode must be one of block, delay');
      }
      if (p.key.startsWith('events.retention.')) valueToStore = validateEventRetentionSetting(sink, dataDir, p.key, p.value);
      sink.setSetting(p.key, valueToStore);
      if (p.key.startsWith('events.retention.')) applyEventRetentionPolicyFromSettings(sink, dataDir, secretValuesProvider);
      if (p.key === 'update.releasesUrl') {
        if (typeof p.value === 'string' && p.value.trim() && autoUpdater.isEnabled()) {
          autoUpdater.start();
        } else {
          autoUpdater.pause();
        }
      }
      if (p.key.startsWith('decision.')) {
        await refreshJudgmentAndCalibration();
      }
      if (p.key.startsWith('embeddings.')) {
        if (p.key === 'embeddings.provider' || p.key === 'embeddings.baseUrl') {
          sink.deleteSetting(LOCAL_EMBEDDINGS_REPLICATED_SETTING);
        }
        await refreshEmbeddingProvidersAsync();
      }
      if (p.key.startsWith('promptCache.warming.')) {
        updatePromptCacheWarming();
      }
      if (p.key === 'routing.tierModels') {
        updateTierModels();
      }
      notifySettingChanged(p.key, valueToStore);
      syncClusterSetting(p.key, valueToStore);
      if (p.key.startsWith('remote.relay')) {
        await reconcileRelayReachability();
      }
      sink.commit([{
        event: {
          type: 'settings.updated',
          permissionMode: policy.clampPermissionMode(sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')),
          autonomyLevel: policy.clampAutonomyLevel(sink.getAutonomyLevel()),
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
        .map((e) => {
          const bootError = failedBootModules.get(e.manifest.id);
          return {
            ...e.manifest,
            enabled: false,
            builtIn: false,
            ...(bootError !== undefined ? { bootError } : {}),
          };
        });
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
      return withKeyedLock(moduleLifecycleLocks, p.moduleId, async () => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon is shutting down');
        }
        if (p.enabled) {
          assertModuleAllowedByManagedPolicy(p.moduleId);
          await registry.ensureRegistered(p.moduleId, () => createContainedOptInModule(entry));
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            await registry.unregister(p.moduleId).catch(() => {});
            throw new Error('Daemon is shutting down');
          }
          failedBootModules.delete(p.moduleId);
          const enabledSet = new Set(getEnabledModules());
          enabledSet.add(p.moduleId);
          const nextEnabled = [...enabledSet];
          sink.setSetting('modules.enabled', nextEnabled);
          notifySettingChanged('modules.enabled', nextEnabled);
          syncClusterSetting('modules.enabled', nextEnabled);
          if (p.moduleId === 'mod-remote-access') {
            await reconcileRelayReachability();
          }
        } else {
          await registry.unregister(p.moduleId);
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            throw new Error('Daemon is shutting down');
          }
          failedBootModules.delete(p.moduleId);
          const enabledSet = new Set(getEnabledModules());
          enabledSet.delete(p.moduleId);
          const nextEnabled = [...enabledSet];
          sink.setSetting('modules.enabled', nextEnabled);
          notifySettingChanged('modules.enabled', nextEnabled);
          syncClusterSetting('modules.enabled', nextEnabled);
          if (p.moduleId === 'mod-remote-access') {
            await reconcileRelayReachability();
          }
        }
        return { ok: true, moduleId: p.moduleId, enabled: p.enabled };
      });
    },
  });

  ctx.registerRpc({
    method: 'v3.import',
    riskClass: 'admin',
    description: 'Run explicit one-way read-only import from GoodVibes v3 (~/.goodvibes/v3 or ~/.goodvibes), with optional archiveV3 organization',
    inputSchema: z.object({ sourceDir: z.string().optional(), archiveV3: z.boolean().optional() }).optional(),
    handler: async (p) => {
      const validatedSourceDir = p?.sourceDir !== undefined
        ? validateV3ImportSourceDir(p.sourceDir, dataDir)
        : undefined;
      const prevMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
      const report = importFromV3({ sourceDir: validatedSourceDir, sink, activeDataDir: dataDir });
      // Always synchronize live policy rules, autonomy level, session ceilings, and driver sessions
      // immediately after `importFromV3` commits — even if optional `archiveLegacyV3ToSubdir` throws.
      policy.reloadRules();
      const rawNextMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
      const clampedNextMode = policy.clampPermissionMode(rawNextMode);
      const clampedNextAutonomy = policy.clampAutonomyLevel(permissionModeToAutonomyLevel(clampedNextMode));
      if (clampedNextMode !== rawNextMode && sink.hasSetting('permissions.mode')) {
        sink.setSetting('permissions.mode', clampedNextMode);
      }
      if (clampedNextMode !== prevMode || rawNextMode !== clampedNextMode) {
        sink.setSetting('autonomy.level', clampedNextAutonomy);
        notifySettingChanged('permissions.mode', clampedNextMode);
        notifySettingChanged('autonomy.level', clampedNextAutonomy);
        syncClusterSetting('permissions.mode', clampedNextMode);
        syncClusterSetting('autonomy.level', clampedNextAutonomy);
        const reclampedSessions = reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
        const toStop: Array<{ readonly session: DriverSession }> = [];
        for (const [sid, active] of [...activeDriverSessions.entries()]) {
          if (active.session.driverId === 'native' && reclampedSessions.has(sid)) {
            if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
            toStop.push(active);
          }
        }
        sink.commit([{
          event: {
            type: 'settings.updated',
            permissionMode: clampedNextMode,
            autonomyLevel: clampedNextAutonomy,
            defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
            providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
          },
        }]);
        for (const active of toStop) {
          await active.session.stop().catch(() => {});
        }
      }
      const archived = p?.archiveV3
        ? archiveLegacyV3ToSubdir(validatedSourceDir ?? join(homedir(), '.goodvibes'), { activeDataDir: dataDir })
        : undefined;
      return archived ? { ...report, archived } : report;
    },
  });

  const buildDaemonHealthPayload = () => ({
    ok: true,
    version: DAEMON_VERSION,
    cursor: sink.getCurrentSeq(),
    managedPolicy: buildManagedPolicySummary(),
    allowThirdPartyPlugins,
    vaultKeyStorage: secrets.masterKeyStorageStatus(),
    dbDiagnostics: buildDaemonDbDiagnostics(sink, secretValuesProvider),
    ...(failedBootModules.size > 0 ? { failedBootModules: Object.fromEntries(failedBootModules.entries()) } : {}),
  });

  ctx.registerRpc({
    method: 'daemon.status',
    riskClass: 'read',
    description: 'Inspect daemon status, active managed policy summary, vault key storage status, DB diagnostics, and plugin posture',
    inputSchema: z.object({}).optional(),
    handler: async () => buildDaemonHealthPayload(),
  });

  ctx.registerRpc({
    method: 'daemon.health',
    riskClass: 'read',
    description: 'Inspect daemon health along with managed policy summary, vault key storage status, and DB diagnostics',
    inputSchema: z.object({}).optional(),
    handler: async () => buildDaemonHealthPayload(),
  });

  ctx.registerRpc({
    method: 'daemon.update.status',
    riskClass: 'read',
    description: 'Return the installed and the newest known version, how an update goes on, auto-updater state, rejected version, and update/rollback receipts',
    inputSchema: z.object({
      isShown: z.boolean().optional().describe('The user sees how an update ended. Until then it stays in the answer'),
    }).optional(),
    handler: async (p) => ({
      ...autoUpdater.getStatus(),
      receipts: bootRollback.getReceipts(),
      ...await updates.overview(p?.isShown),
    }),
  });

  ctx.registerRpc({
    method: 'daemon.update.check',
    riskClass: 'admin',
    description: 'Look for the newest version of GoodVibes: the newest release, or the newest commit of the Git checkout it runs from. Installs nothing',
    inputSchema: z.object({
      /** Ask now, also when the answer of the last hour is there. */
      fresh: z.boolean().optional(),
    }).optional(),
    handler: async (p) => updates.look(p?.fresh !== false),
  });

  ctx.registerRpc({
    method: 'daemon.update.install',
    riskClass: 'admin',
    description: 'Update GoodVibes to the newest version once the running replies are finished, and restart it. Answers at once; daemon.update.status says how it goes on',
    inputSchema: z.object({}).optional(),
    handler: async () => updates.install(),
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
    riskClass: 'admin',
    description: 'List dead-lettered outbox side effects for operator inspection, page by page',
    inputSchema: OutboxPageInputSchema,
    handler: async (p) => sink.pageOfOutbox('dead_letter', p?.limit, p?.cursor),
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
    description: 'Inspect WebSocket fanout memoization, SSE stream count, EffectWorker concurrency, boot timing, and RPC latency metrics',
    inputSchema: z.object({}).optional(),
    handler: async () => buildTransportMetricsSnapshot(daemon),
  });

  ctx.registerRpc({
    method: 'daemon.perf.metrics',
    riskClass: 'read',
    exposure: 'ui',
    description: 'Inspect daemon cold-start boot timings, RPC latency metrics, and control-plane budget violations',
    inputSchema: z.object({}).optional(),
    handler: async () => buildDaemonPerfMetricsSnapshot(daemon),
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

  ctx.registerRpc({
    method: 'fleet.status',
    riskClass: 'read',
    description: 'Synchronize externally observed CLI harnesses and return fleet process status, aggregate usage, and paused sessions',
    inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const isPeer = isPeerPrincipal(caller);
      if (!isRestrictedDevicePrincipal(caller)) {
        await syncObservedFleetProcesses();
      }
      const includeBackground = p?.includeBackground ?? false;
      const allowedSessionIds = getPrincipalAllowedSessionIds(caller, sink);
      const readFilter = buildFleetReadFilterForPrincipal(
        caller,
        buildDefaultExportRedactionContext({ profileValues: live.ownerProfileStore?.exportMaskValues() ?? [] }),
        allowedSessionIds,
      );
      const { nodes, aggregate } = fleet.listProcessNodesForPrincipal(includeBackground, readFilter);
      const allowedSet = allowedSessionIds ? new Set(allowedSessionIds) : undefined;
      const pausedSessions = caller?.sessionId
        ? (pausedFleetSessions.has(caller.sessionId) ? [caller.sessionId] : [])
        : allowedSet
          ? [...pausedFleetSessions].filter((sid) => allowedSet.has(sid))
          : isPeer
            ? [...pausedFleetSessions].filter((sid) => nodes.some((n) => n.sessionId === sid))
            : [...pausedFleetSessions];
      return { nodes, aggregate, pausedSessions };
    },
  });
}
