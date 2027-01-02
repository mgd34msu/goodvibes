import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalScopeSchema,
  AUTONOMY_LEVEL_SPECS,
  autonomyLevelToPermissionMode,
  agentRows,
  DriverIdSchema,
  getAutonomyLevelSpec,
  HISTORY_AS_TEXT,
  isHistoryTokens,
  isProgramChoiceKey,
  isPurchaseWait,
  NAMED_THINKING_LEVELS,
  NOT_DONE_ON_DEVICE,
  notAllowed,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  programOfKey,
  PURCHASE_WAIT,
  ReasoningEffortSchema,
  settingsOfChoice,
  thinkingLevels,
  type AutonomyLevel,
  type DriverId,
  type ModuleContext,
  type PermissionMode,
  type ProgramModels,
  type ProgramRef,
  type WhyNotDone,
} from '@goodvibes/contracts';
import { assertDriverModelCompatible, assertProviderDriverCompatible, type DriverSession } from '@goodvibes/driver-core';
import { archiveLegacyV3ToSubdir, importFromV3 } from '@goodvibes/import-v3';
import { validateRelayUrl } from './opt-in-ports.ts';
import {
  findLocalCalibrationRecord,
  gateRegistry,
  givenNote,
  isRelativePath,
  levelsWithoutModel,
  notInManagedPolicy,
  platformDecisionRegistry,
  remarkOnRule,
  signInTheWay,
  type NeverRunPattern,
  type RememberedRule,
} from '@goodvibes/policy';
import { redactValue } from '@goodvibes/redaction';
import { assertSafePublicHttpsUrlResolved, assertSafeServiceBaseUrlResolved, ONLY_TO_SAVE } from '@goodvibes/sandbox';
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
  reclampAllSessionCeilingsForLiveGlobal,
  requestPrincipalStorage,
  sanitizeSnapshotForPrincipal,
  SESSION_CEILING_SETTING_PREFIX,
  toPrincipalIdempotencyScope,
  validateWorkspacePath,
  whyNot,
  withKeyedLock,
} from './auth-principals.ts';
import { pickLevelIn } from './chat-autonomy-level.ts';
import type { DaemonContext } from './daemon-context.ts';
import { buildDaemonPerfMetricsSnapshot, buildTransportMetricsSnapshot } from './daemon-perf.ts';
import { applyEventRetentionPolicyFromSettings, buildDaemonDbDiagnostics, validateEventRetentionSetting } from './daemon-storage.ts';
import { DECISION_KEYS_SETTING } from './decision-model.ts';
import { requestForDevice } from './device-requests.ts';
import { findSameProject, HandoffProjectSchema } from './handoff-folders.ts';
import { isStepUpScope, resolveEffectiveStepUpScope } from './http/shared.ts';
import { isAllowedDecisionSecretKey } from './judgment-wiring.ts';
import { settingValue, whyUnknownSetting } from './setting-names.ts';
import { runFor, setForRun } from './settings-of-runs.ts';
import { remarkOnToolName } from './tool-name-remark.ts';
import { LentDeviceSchema } from './agent-device-grants.ts';
import { lateAnswerLine, OTHER_DEVICE_ASKED } from './phone-command-store.ts';
import { ProjectFiles } from './project-files.ts';
import { PROJECT_MOVES_SETTING } from './project-moves.ts';
import { RUN_LOANS_SETTING, RunIdSchema } from './run-loans.ts';
import { PROJECT_PLACES_SETTING } from './moved-project-folders.ts';
import { ALLOWED_ORIGINS_SETTING, originOf, parseTunnelHostname, TUNNEL_HOSTNAME_SETTING } from './remote-origins.ts';
import { LINK_LEVEL_SETTING_PREFIX } from './share-link-level.ts';
import { assertProjectFolder, discoverProjectSkills, isSameFolder, projectFolderFor, projectToStartIn } from './folder-project-lookup.ts';

/** The level that counts now, with the reason when it isn't the one that was asked for. */
const storedLevel = (asked: string, value: string): { readonly ok: true; readonly value: string; readonly note?: string } =>
  ({ ok: true, value, ...(value === asked ? {} : { note: 'The rules of your organization don\'t allow more.' }) });

const ADMIN_ONLY_SETTING_PREFIXES = [
  'owner.',
  'cloudflare.',
  'session.overrides.',
  'session.ceiling.',
  'session.linklevel.',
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
  'sandbox.', 'safety.', 'a2a.', 'kanban.', 'bitbucket.', 'azdo.', 'projects.', 'runs.',
] as const;

/** Written by the service alone. */
const SERVICE_SETTINGS: ReadonlySet<string> = new Set([
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  DECISION_KEYS_SETTING,
  PROJECT_PLACES_SETTING,
  PROJECT_MOVES_SETTING,
  RUN_LOANS_SETTING,
]);

const NEVER_RUN_HAS_ITS_OWN = 'The never-run list is changed rule by rule, in Settings under Permissions.';
const CHAT_HAS_ITS_OWN = 'What is set for a chat is changed in that chat.';
const keptByGoodVibes = (key: string): string => `GoodVibes keeps ${key} itself, so it can't be changed here.`;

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
    tools,
    nativeDriver,
    fleet,
    exposure,
    bootRollback,
    autoUpdater,
    updates,
    live,
    containment,
    activeDriverSessions,
    pausedFleetSessions,
    phoneCommandStore,
    lentDevices,
    deviceRequests,
    failedBootModules,
    unexpectedErrors,
    optInMap,
    moduleLifecycleLocks,
    sessionMutationLocks,
    secretValuesProvider,
    assertDriverAllowedByManagedPolicy,
    assertModuleAllowedByManagedPolicy,
    buildManagedPolicySummary,
    refreshJudgmentAndCalibration,
    reloadCalibrationIfDiskChanged,
    computeDecisionDrift,
    resolveSessionCwd,
    refreshEmbeddingProvidersAsync,
    updatePromptCacheWarming,
    updateTierModels,
    outsidePrograms,
    notifySettingChanged,
    syncClusterSetting,
    syncClusterFeature,
    syncClusterNeverRunRule,
    reconcileRelayReachability,
    getEnabledModules,
    createContainedOptInModule,
    harnessProviderService,
  } = daemon;
  const projectFiles = new ProjectFiles({ requireOsContainment: () => policy.requiresOsContainment() });

  /**
   * A level with a name of its own can always be set, as a model that isn't listed can have it. The program is only asked
   * for others when it hasn't said yet which it has.
   */
  const assertProgramHasLevel = async ({ driverId, acpAgentId }: ProgramRef, key: string, level: string): Promise<void> => {
    if (NAMED_THINKING_LEVELS.includes(level)) return;
    const levelsIn = ({ models, options: ofAll }: ProgramModels): readonly string[] =>
      [ofAll, ...models.map(({ options: ofModel }) => ofModel)].flatMap((ofOne) => thinkingLevels(ofOne)?.choices.map(({ id }) => id) ?? []);
    const saved = levelsIn(harnessProviderService.savedModels(driverId, { acpAgentId }));
    const said = saved.length > 0 ? saved : levelsIn(await harnessProviderService.getModels(driverId, { acpAgentId }));
    const canHaveOthers = driverId === 'acp' || driverId === 'opencode';
    if (said.length > 0 ? !said.includes(level) : !canHaveOthers) {
      throw new Error(`${key} must be one of ${[...new Set([...NAMED_THINKING_LEVELS, ...said])].join(', ')}.`);
    }
  };

  /** What the user switches off stays off: the Cloudflare tunnel is not opened again with the module. */
  const switchOff = async (moduleId: string): Promise<void> => {
    if (moduleId === 'mod-cloudflare') live.cloudflareService?.manager.forgetTunnel();
    await registry.unregister(moduleId);
  };

  /** Settings and permission rules as a device with limited rights gets them. */
  const withoutSecretsAndIdentity = <T>(value: T): T => {
    const context = buildDefaultExportRedactionContext({
      secretValues: secretValuesProvider(),
      profileValues: live.ownerProfileStore?.exportMaskValues() ?? [],
    });
    // A long list comes whole: cleaned as one value, it would be cut as in a log.
    return (Array.isArray(value) ? value.map((entry) => redactValue(entry, 'log', context)) : redactValue(value, 'log', context)) as T;
  };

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
    description: 'Add or update a workspace project. Its folder has to be there, or is made with `createFolder`',
    inputSchema: z.object({
      id: z.string().optional(),
      name: z.string().min(1),
      path: z.string().min(1),
      /** Work starts in this folder: the project there already is for it, or for a folder above it, is used as it is. */
      orProjectAbove: z.boolean().optional(),
      createFolder: z.boolean().optional(),
    }),
    handler: async (p) => {
      const path = validateWorkspacePath(p.path);
      const existing = p.orProjectAbove ? projectToStartIn(path, sink) : undefined;
      // The folder of a project that is only changed, by its id, can be away for a while, as on a drive.
      const isChanged = p.id !== undefined && sink.listProjects().some((project) => project.path === path);
      if (!existing && !isChanged) assertProjectFolder(path, p.createFolder === true);
      const { id, name } = existing ?? p;
      const upserted = engine.upsertProject({
        name,
        path: existing?.path ?? path,
        ...(id !== undefined ? { id } : {}),
      });
      // Starting to work in a folder is not adding it again.
      if (!p.orProjectAbove) daemon.projectPlaces.take(path);
      discoverProjectSkills(daemon);
      return { ...upserted, ...(existing && !isSameFolder(existing.path, path) ? { startIn: path } : {}) };
    },
  });

  ctx.registerRpc({
    method: 'project.unlist',
    riskClass: 'admin',
    description: 'Take a project off the list. Its folder, its chats and what runs in it stay. `project.upsert` with its folder brings it back',
    inputSchema: z.object({ projectId: z.string().min(1) }),
    handler: async ({ projectId }) => {
      const project = sink.listProjects().find(({ id }) => id === projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      return project.unlisted ? project : engine.upsertProject({ ...project, unlisted: true });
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
    description: 'Find the files and folders of a project by a part of their path, page by page, for an @ in a message',
    inputSchema: z.object({
      cwd: z.string().min(1),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(400).optional(),
      offset: z.number().int().min(0).optional(),
      /** Answer when the look through the files that is under way has ended. */
      wait: z.boolean().optional(),
    }),
    handler: ({ cwd, query = '', limit = 120, offset = 0, wait = false }, call) =>
      projectFiles.find(containment.assertContainedInRegisteredProject(cwd), { query, limit, offset, wait }, call?.signal),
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
      const caller = requestPrincipalStorage.getStore();
      return cleanRpcOutputForPrincipal({
        path: resolvedPath,
        status,
        trusted: status === 'trusted',
        // Whether there is a folder, and the name of the user in the path of the home folder, are for who has full rights.
        ...(isRestrictedDevicePrincipal(caller) ? {} : { exists: existsSync(folder), home: homedir() }),
      }, caller);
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
      // Trust can be taken back from one that is gone.
      if (p.trusted) assertProjectFolder(resolvedPath, false);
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
    handler: () => cleanRpcOutputForPrincipal({ workspaces: sink.listTrustedWorkspaces() }, requestPrincipalStorage.getStore()),
  });

  /**
   * Sets the level that was picked: of the chat it was picked in, when that one has a level of its own, else of all that have
   * none. Replies that run go on: GoodVibes' own agent has the new level from its next action, another program from its next
   * turn (turn-pipeline.ts).
   */
  const pickLevel = async (autonomyLevel: AutonomyLevel, permissionMode: PermissionMode, sessionId: string | undefined) => {
    const isOfChat = sessionId !== undefined && await withKeyedLock(
      sessionMutationLocks, sessionId, async () => pickLevelIn(daemon, sessionId, { autonomyLevel, permissionMode }),
    );
    if (!isOfChat) {
      engine.setPermissionMode(permissionMode, autonomyLevel);
      reclampAllSessionCeilingsForLiveGlobal(sink, engine, policy);
      for (const [key, value] of [['autonomy.level', autonomyLevel], ['permissions.mode', permissionMode]] as const) {
        notifySettingChanged(key, value);
        syncClusterSetting(key, value);
      }
    }
    return {
      /** Only this chat has it now. */
      isOfChat,
      /** What the chat runs at. A chat of a channel can be held to less than what was picked. */
      ...(sessionId === undefined ? {} : { chatLevel: engine.effectiveAutonomyLevel(sessionId) }),
    };
  };

  ctx.registerRpc({
    method: 'permissions.setMode',
    riskClass: 'admin',
    description: 'Set active permission mode (ask, jev-decides, plan, just-vibes, yolo), as autonomy.set does',
    inputSchema: z.object({ mode: PermissionModeSchema, sessionId: z.string().min(1).optional() }),
    handler: async (p) => {
      const mode = policy.clampPermissionMode(p.mode);
      const picked = await pickLevel(policy.clampAutonomyLevel(permissionModeToAutonomyLevel(mode)), mode, p.sessionId);
      return { mode, ...picked };
    },
  });

  /** The rules, and with each that never counts, only at High or not yet, the reason. */
  const rulesWithRemarks = async (): Promise<Array<RememberedRule & { readonly remark?: string }>> => {
    const kinds = new Map(tools.list().map(({ name, riskClass }) => [name.toLowerCase(), riskClass]));
    const rules: Array<RememberedRule & { readonly remark?: string }> = [];
    for (const rule of policy.listRules()) {
      // A rule with a match key comes from a card, so its tool was there.
      const remark = (rule.matchKey === undefined ? remarkOnToolName(rule.toolName, daemon) : undefined)
        ?? await remarkOnRule(rule, kinds.get(rule.toolName.trim().toLowerCase()));
      rules.push(remark === undefined ? rule : { ...rule, remark });
    }
    return rules;
  };

  ctx.registerRpc({
    method: 'permissions.rules.list',
    riskClass: 'admin',
    description: 'List durable permission allow/deny rules',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = requestPrincipalStorage.getStore();
      const rules = await rulesWithRemarks();
      return { rules: isRestrictedDevicePrincipal(caller) ? withoutSecretsAndIdentity(rules) : rules };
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
      workspaceRoot: z.string().refine(isAbsolute, 'The folder of the project must be a full path').optional(),
      commandPrefix: z.string().min(1).optional(),
      pathPrefix: z.string().min(1).optional(),
      forRun: RunIdSchema.optional(),
    }),
    handler: async (p) => {
      if (p.scope === 'workspace' && !p.workspaceRoot?.trim()) {
        throw new Error('A rule for one project needs the folder of it (workspaceRoot).');
      }
      if (p.scope === 'session' && !p.sessionId?.trim()) {
        throw new Error('A rule for one chat needs that chat (sessionId).');
      }
      const isRelativeAllow = p.action === 'allow' && p.pathPrefix !== undefined && isRelativePath(p.pathPrefix);
      const workspaceRoot = p.workspaceRoot
        ?? (isRelativeAllow && p.scope === 'session' && p.sessionId ? resolveSessionCwd(p.sessionId) : undefined);
      if (isRelativeAllow && !workspaceRoot) {
        throw new Error('This rule needs the full path of the folder, because it doesn\'t belong to one project.');
      }
      const isKept = policy.remember({
        scope: p.scope,
        toolName: p.toolName,
        action: p.action,
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(workspaceRoot ? { workspaceRoot } : {}),
        ...(p.commandPrefix ? { commandPrefix: p.commandPrefix } : {}),
        ...(p.pathPrefix ? { pathPrefix: p.pathPrefix } : {}),
        ...(p.forRun ? { isForRun: true } : {}),
        ...(!p.commandPrefix && !p.pathPrefix
          ? { covers: p.toolName.trim() === '*' ? 'every tool' : `every use of ${p.toolName.trim()}` }
          : {}),
      });
      if (!isKept) {
        const sign = signInTheWay(p.pathPrefix ?? '', workspaceRoot, process.env['HOME']?.trim() || homedir());
        throw new Error(sign === undefined
          ? 'This can\'t be allowed: it covers the whole project, your home folder or the system. Name one folder, such as src/.'
          : sign === '*' || sign === '?'
            ? `This can't be allowed: there is a ${sign} in it. Name one folder, such as src/. Everything in it is allowed then.`
            : `This can't be allowed: there is a ${sign} in it, and no folder or file has exactly this name. Name one that is there.`);
      }
      const saved = p.scope === 'once' ? undefined : policy.listRules().at(-1);
      if (p.forRun && saved) daemon.runLoans.lendRule(p.forRun, saved);
      const rules = await rulesWithRemarks();
      return { rules, saved: saved && rules.find(({ id }) => id === saved.id) };
    },
  });

  ctx.registerRpc({
    method: 'run.end',
    riskClass: 'admin',
    description: 'A run of the command line is over: what was set for it alone is as it was before. The same happens by itself when its connection ends',
    inputSchema: z.object({ id: RunIdSchema }),
    handler: async ({ id }) => {
      await daemon.runLoans.end(id);
      return { ok: true };
    },
  });

  ctx.registerRpc({
    method: 'run.rejoin',
    riskClass: 'admin',
    description: 'A run of the command line that was cut off is there again, and gets back what was set for it alone',
    inputSchema: z.object({ id: RunIdSchema }),
    handler: async ({ id }) => {
      await daemon.runLoans.rejoin(id);
      return { ok: true };
    },
  });

  ctx.registerRpc({
    method: 'permissions.rules.revoke',
    riskClass: 'admin',
    description: 'Revoke a stored permission rule by ID',
    inputSchema: z.object({ id: z.string().min(1) }),
    handler: async (p) => ({ revoked: policy.revokeRule(p.id) }),
  });

  const neverRunPatterns = (): Array<NeverRunPattern & { readonly note?: string }> => policy.listNeverRunPatterns().map((entry) => {
    const note = givenNote(entry);
    return note === undefined ? entry : { ...entry, note };
  });

  ctx.registerRpc({
    method: 'permissions.neverRun.list',
    riskClass: 'admin',
    description: 'List owner never-run hard-deny shell patterns (enforced even in YOLO mode)',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = requestPrincipalStorage.getStore();
      const patterns = neverRunPatterns();
      return { patterns: isRestrictedDevicePrincipal(caller) ? withoutSecretsAndIdentity(patterns) : patterns };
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
      syncClusterNeverRunRule(added.pattern);
      return { pattern: added, patterns: neverRunPatterns() };
    },
  });

  ctx.registerRpc({
    method: 'permissions.neverRun.remove',
    riskClass: 'admin',
    description: 'Remove a custom owner never-run pattern by ID',
    inputSchema: z.object({ id: z.string().min(1) }),
    handler: async (p) => {
      const rule = policy.listNeverRunPatterns().find(({ id }) => id === p.id);
      const removed = policy.removeNeverRunPattern(p.id);
      if (rule && removed) {
        sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
        syncClusterNeverRunRule(rule.pattern);
      }
      return { removed, patterns: neverRunPatterns() };
    },
  });

  ctx.registerRpc({
    method: 'exposure.list',
    riskClass: 'read',
    description: 'List untrusted external-content exposures recorded for a session',
    inputSchema: z.object({ sessionId: z.string().min(1) }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      if (caller?.sessionId && caller.sessionId !== p.sessionId) throw notAllowed(whyNot(caller));
      assertPrincipalCanAccessSession(caller, sink.getSession(p.sessionId));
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
    description: 'Show which decision model is set and what is known about how well it does',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      await reloadCalibrationIfDiskChanged().catch(() => false);
      const record = live.currentDecisionTarget ? findLocalCalibrationRecord(dataDir, live.currentDecisionTarget) : null;
      return {
        configured: Boolean(live.currentDecisionTarget),
        target: live.currentDecisionTarget ?? null,
        calibrated: record?.passed === true,
        calibrationRecord: record,
        gateBatteryCount: gateRegistry.list().length,
        platformBatteryCount: platformDecisionRegistry.list().length,
      };
    },
  });

  ctx.registerRpc({
    method: 'calibration.reload',
    riskClass: 'admin',
    description: 'Read the calibration files of the decision model again',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      await refreshJudgmentAndCalibration();
      const record = live.currentDecisionTarget ? findLocalCalibrationRecord(dataDir, live.currentDecisionTarget) : null;
      return {
        ok: true,
        configured: Boolean(live.currentDecisionTarget),
        target: live.currentDecisionTarget ?? null,
        calibrated: record?.passed === true,
        calibrationRecord: record,
      };
    },
  });

  ctx.registerRpc({
    method: 'decision.drift',
    riskClass: 'read',
    description: 'Show how the last decisions of the decision model went and how often you decided differently',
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
    const highWithoutModel = policy.highWithoutModel();
    return {
      configuredLevel,
      effectiveLevel: !withoutModel ? configuredLevel : configuredLevel === 'high' ? highWithoutModel : 'low',
      decisionModelAvailable,
      /** One is set and does not answer. That is a fault, and having none set is not. */
      ...(failing ? { decisionModelFails: true } : {}),
      /** While a model that is set does not answer, and at Medium also while none is set, since it asks about more then. */
      fallbackActive: withoutModel && (failing || configuredLevel === 'medium'),
      /** Given at every level: where the level is chosen it says what Medium and High would do. */
      ...(decisionModelAvailable
        ? {}
        : { fallbackReason: `${why}, so ${levelsWithoutModel(highWithoutModel)}.` }),
    };
  };

  ctx.registerRpc({
    method: 'autonomy.get',
    riskClass: 'read',
    description: 'Get the active Autonomy Slider level (off|low|medium|high|max|yolo), or the one a chat runs at, and full slider specification',
    inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      const chat = p?.sessionId === undefined ? undefined : sink.getSession(p.sessionId);
      assertPrincipalCanAccessSession(requestPrincipalStorage.getStore(), chat);
      const level = chat ? engine.effectiveAutonomyLevel(chat.id) : policy.clampAutonomyLevel(sink.getAutonomyLevel());
      const mode = policy.clampPermissionMode(
        chat?.autonomyLevel ? autonomyLevelToPermissionMode(level) : sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
      );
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
    description: 'Set the unified Autonomy Slider level (off|low|medium|high|max|yolo) and sync permission mode. With the chat it is picked in, a level that chat has of its own is changed instead',
    inputSchema: z.object({ level: z.string().min(1), sessionId: z.string().min(1).optional() }),
    handler: async (p) => {
      const parsed = parseAutonomyLevel(p.level);
      if (!parsed) throw new Error('autonomy.set level must be one of off, low, medium, high, max, yolo');
      const clampedLevel = policy.clampAutonomyLevel(parsed);
      const spec = getAutonomyLevelSpec(clampedLevel);
      const clampedMode = policy.clampPermissionMode(spec.permissionMode);
      const picked = await pickLevel(clampedLevel, clampedMode, p.sessionId);
      const fallbackMeta = buildAutonomyFallbackMeta(clampedLevel);
      return {
        ok: true,
        level: clampedLevel,
        ...picked,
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
    description: 'Resolve an unknown outbox row by re-queuing or abandoning it, or abandon a dead-lettered one',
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

  const assertPhoneCommandCaller = (caller: ReturnType<typeof requestPrincipalStorage.getStore>): void => {
    if (caller && (caller.kind === 'guest' || (caller.kind === 'user' && !isAdminPrincipal(caller)))) throw notAllowed(whyNot(caller));
  };

  ctx.registerRpc({
    method: 'phone.pendingCommands',
    riskClass: 'read',
    description: 'List pending commands dispatched to a phone node',
    inputSchema: z.object({ deviceId: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      assertPhoneCommandCaller(caller);
      const targetDeviceId = caller?.kind === 'device' ? caller.deviceId : p?.deviceId;
      const pending = phoneCommandStore.listPending(targetDeviceId, clockNow());
      if (targetDeviceId !== undefined) deviceRequests.seenBy(pending);
      return { commands: pending.map(requestForDevice) };
    },
  });

  /** A device speaks for itself only. */
  const deviceSpokenFor = (deviceId: string): string => {
    const caller = requestPrincipalStorage.getStore();
    assertPhoneCommandCaller(caller);
    if (isPeerPrincipal(caller)) throw notAllowed(whyNot(caller));
    if (caller?.kind === 'device' && !isAdminPrincipal(caller) && caller.deviceId !== deviceId) {
      throw notAllowed('From here only this device can be lent to the agent, and no other.');
    }
    return deviceId;
  };

  ctx.registerRpc({
    method: 'phone.lent',
    riskClass: 'read',
    description: 'List the devices the user has lent to the agent',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = requestPrincipalStorage.getStore();
      // A sign-in is no device, so it has none of its own to list.
      if (caller?.kind === 'user' && !isAdminPrincipal(caller)) return { devices: [] };
      assertPhoneCommandCaller(caller);
      const devices = lentDevices.list();
      if (caller?.kind !== 'device') return { devices };
      const { deviceId } = caller;
      return { deviceId, devices: isAdminPrincipal(caller) ? devices : devices.filter((device) => device.deviceId === deviceId) };
    },
  });

  ctx.registerRpc({
    method: 'phone.lend',
    riskClass: 'write',
    description: 'Lend a device to the agent, or change its name or what is never allowed on it',
    inputSchema: LentDeviceSchema,
    handler: async (device) => {
      lentDevices.lend({ ...device, deviceId: deviceSpokenFor(device.deviceId) });
      return { ok: true };
    },
  });

  ctx.registerRpc({
    method: 'phone.takeBack',
    riskClass: 'write',
    description: 'Take a device back that was lent to the agent',
    inputSchema: z.object({ deviceId: z.string().min(1) }),
    handler: async ({ deviceId }) => {
      const isTakenBack = lentDevices.takeBack(deviceSpokenFor(deviceId));
      if (isTakenBack) deviceRequests.takenBack(deviceId);
      return { ok: true, isTakenBack };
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
    assertPhoneCommandCaller(caller);
    const nowMs = clockNow();
    const stored = phoneCommandStore.get(p.commandId, nowMs);
    if (!stored) throw new Error(lateAnswerLine('expired'));
    const trackedOwnerDeviceId = stored.deviceId;
    if (caller?.kind === 'device') {
      if (isPeerPrincipal(caller)) throw notAllowed(whyNot(caller));
      if (trackedOwnerDeviceId !== caller.deviceId || (p.deviceId ?? caller.deviceId) !== caller.deviceId) throw notAllowed(OTHER_DEVICE_ASKED);
    }
    if (stored.status !== 'pending') throw new Error(lateAnswerLine(stored.status));
    const { record } = phoneCommandStore.recordResult({
      commandId: p.commandId,
      deviceId: trackedOwnerDeviceId,
      command: stored.command,
      ok: p.ok,
      ...(p.output !== undefined ? { output: p.output } : {}),
      ...(p.error !== undefined ? { error: p.error } : {}),
      completedAt: nowMs,
    });
    deviceRequests.answered(record);
    return { ok: true };
  };

  ctx.registerRpc({
    method: 'phone.decline',
    riskClass: 'write',
    description: 'Tell the agent why a device did not do what it was asked for',
    inputSchema: z.object({
      commandId: z.string().min(1),
      why: z.enum(['never', 'notAllowed', 'notPossible', 'notSent', 'gone', 'unknown'] as const satisfies readonly WhyNotDone[]),
      deviceId: z.string().min(1).optional(),
    }),
    handler: async ({ why, ...request }) => handlePhoneCommandResult({ ...request, ok: false, error: NOT_DONE_ON_DEVICE[why] }),
  });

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
    method: 'settings.get',
    riskClass: 'read',
    description: 'Read a daemon setting',
    inputSchema: z.object({ key: z.string().min(1) }),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const restricted = isRestrictedDevicePrincipal(caller);
      if (restricted && isAdminOnlySettingKey(p.key)) throw notAllowed(whyNot(caller));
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
        throw new Error(NEVER_RUN_HAS_ITS_OWN);
      }
      if (p.key.startsWith('session.overrides.')) {
        throw new Error(CHAT_HAS_ITS_OWN);
      }
      if (p.key.startsWith(SESSION_CEILING_SETTING_PREFIX) || p.key.startsWith(LINK_LEVEL_SETTING_PREFIX)) {
        throw new Error(keptByGoodVibes(p.key));
      }
      if (SERVICE_SETTINGS.has(p.key)) {
        throw new Error(keptByGoodVibes(p.key));
      }
      if (p.key === 'modules.enabled') {
        let remoteAccessDisabled = false;
        const hadSetting = sink.hasSetting('modules.enabled');
        const wereOn = getEnabledModules();
        const tellGroup = (): void => {
          for (const modId of wereOn) if (!registry.has(modId)) syncClusterFeature(modId, false);
        };
        try {
          for (const modId of optInMap.keys()) {
            if (!registry.has(modId)) {
              failedBootModules.delete(modId);
              continue;
            }
            await withKeyedLock(moduleLifecycleLocks, modId, async () => {
              if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                throw new Error('GoodVibes is stopping.');
              }
              if (registry.has(modId)) {
                await switchOff(modId);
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
            } else {
              sink.deleteSetting('modules.enabled');
              notifySettingChanged('modules.enabled', undefined);
            }
            tellGroup();
            if (remoteAccessDisabled) {
              await reconcileRelayReachability().catch(() => {});
            }
            engine.tellSettings();
          }
          throw err;
        }
        const deleted = sink.deleteSetting('modules.enabled') || hadSetting;
        if (remoteAccessDisabled) {
          await reconcileRelayReachability();
        }
        notifySettingChanged('modules.enabled', undefined);
        tellGroup();
        engine.tellSettings();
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
      engine.tellSettings();
      return { ok: true, deleted };
    },
  });

  ctx.registerRpc({
    method: 'settings.set',
    riskClass: 'admin',
    description: 'Write a validated daemon setting and broadcast settings.updated',
    inputSchema: z.object({
      key: z.string().min(1),
      value: z.unknown().refine((v) => v !== undefined, 'value is required'),
      /** It names another service for speech. The model and the voice that were chosen of the one before go in the same moment. */
      isOtherService: z.boolean().optional(),
      forRun: RunIdSchema.optional(),
    }),
    // Of a run, most are kept with its connection, and nobody else sees them. The others are stored, and go back after it.
    handler: async (given) => daemon.runLoans.lend(runFor(given.key) ? undefined : given.forRun, [{ name: given.key }], async () => {
      const p = { ...given, value: settingValue(given.key, given.value) };
      const run = p.forRun ? runFor(p.key) : undefined;
      if (p.key === 'modules.enabled') {
        if (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string')) {
          throw new Error('modules.enabled must be an array of module IDs');
        }
        const desiredList: string[] = [];
        for (const modId of p.value) {
          if (!optInMap.has(modId)) {
            throw new Error(`There is no module "${modId}".`);
          }
          assertModuleAllowedByManagedPolicy(modId);
          if (!desiredList.includes(modId)) desiredList.push(modId);
        }
        const desiredSet = new Set(desiredList);
        const wereOn = new Set(getEnabledModules());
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
                throw new Error('GoodVibes is stopping.');
              }
              if (wantEnabled) {
                assertModuleAllowedByManagedPolicy(modId);
                await registry.ensureRegistered(modId, () => createContainedOptInModule(entry));
                if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                  await registry.unregister(modId).catch(() => {});
                  throw new Error('GoodVibes is stopping.');
                }
                failedBootModules.delete(modId);
              } else {
                await switchOff(modId);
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
          for (const modId of optInMap.keys()) {
            const isOn = effectiveEnabled.includes(modId);
            if (isOn !== wereOn.has(modId)) syncClusterFeature(modId, isOn);
          }
          if (remoteAccessToggled) {
            if (loopErr !== undefined) {
              await reconcileRelayReachability().catch(() => {});
            } else {
              await reconcileRelayReachability();
            }
          }
          engine.tellSettings();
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
        return storedLevel(parsed, clampedLevel);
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
        return storedLevel(parsed.data, clampedMode);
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
        throw new Error(NEVER_RUN_HAS_ITS_OWN);
      }
      if (p.key === 'model.default' || isProgramChoiceKey(p.key)) {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error(`${p.key} must be a string or null`);
        }
        const [, name = '', what] = /^drivers\.(.+)\.(model|reasoningEffort)$/.exec(p.key) ?? [];
        const program = programOfKey(name);
        if (program && p.value && p.value !== 'auto') {
          if (what === 'model') assertDriverModelCompatible(program.driverId, p.value);
          else await assertProgramHasLevel(program, p.key, p.value.trim());
        }
        if (run) {
          const model = p.value?.trim();
          setForRun(daemon, run, p.key, model && model.toLowerCase() !== 'auto' ? model : undefined);
          return { ok: true, isOfConnection: true };
        }
        const nextDefault = engine.setDefaultModel(p.value, p.key);
        notifySettingChanged(p.key, nextDefault);
        syncClusterSetting(p.key, nextDefault);
        return { ok: true };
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
          await assertSafeServiceBaseUrlResolved(p.value.trim(), `the address of the ${p.key === 'embeddings.baseUrl' ? 'embedding provider' : 'decision model'}`, ONLY_TO_SAVE);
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
        await Promise.all(addresses.map((address) => assertSafeServiceBaseUrlResolved(address, 'the address of the decision model', ONLY_TO_SAVE)));
      }
      if (p.key.startsWith('session.overrides.')) {
        throw new Error(CHAT_HAS_ITS_OWN);
      }
      if (p.key.startsWith(SESSION_CEILING_SETTING_PREFIX) || p.key.startsWith(LINK_LEVEL_SETTING_PREFIX)) {
        throw new Error(keptByGoodVibes(p.key));
      }
      if (SERVICE_SETTINGS.has(p.key)) {
        throw new Error(keptByGoodVibes(p.key));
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
          throw new Error(notInManagedPolicy(managedPolicy, 'remote access'));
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
      }
      if (p.key === 'remote.stepUpScope' && p.value !== null && !isStepUpScope(p.value)) {
        throw new Error('remote.stepUpScope must be one of off, relay, all-remote');
      }
      const asksForPasskey = p.key === 'remote.requireStepUpForMutations'
        ? p.value === true
        : p.key === 'remote.stepUpScope' && resolveEffectiveStepUpScope({
          getSetting: <T>(key: string, fallback: T): T => (key === p.key ? p.value as T : sink.getSetting(key, fallback)),
        }) !== 'off';
      if (asksForPasskey) {
        if (!live.remoteAccessService) {
          throw new Error('The module “Remote Access”, which checks passkeys, is switched off. Switch it on first.');
        }
        const admission = live.remoteAccessService.stepUp.admitStepUpRequirement(true);
        if (!admission.admitted) {
          throw new Error(admission.reason);
        }
      }
      if (p.key === ALLOWED_ORIGINS_SETTING) {
        if (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string')) {
          throw new Error('remote.allowedOrigins must be an array of origin strings');
        }
        for (const entry of p.value) {
          if (!isValidWildcardOriginPattern(entry)) {
            throw new Error(`Overbroad wildcard origin refused: "${entry}"`);
          }
        }
        valueToStore = [...new Set(p.value.map((entry) => originOf(entry) ?? entry))];
      }
      if (p.key === TUNNEL_HOSTNAME_SETTING) {
        if (p.value !== null && typeof p.value !== 'string') {
          throw new Error(`${TUNNEL_HOSTNAME_SETTING} must be a string or null`);
        }
        valueToStore = p.value?.trim() ? parseTunnelHostname(p.value) : null;
        if (valueToStore !== null && managedPolicy?.limits?.allowRemoteAccess === false) {
          throw new Error(notInManagedPolicy(managedPolicy, 'remote access'));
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
        throw new Error('power.workInhibitMaxMinutes must be a whole number of minutes from 1 to 1440');
      }
      if (
        (p.key === 'power.defaultLeaseTtlMs' || p.key === 'power.maxLeaseTtlMs')
        && (typeof p.value !== 'number' || !Number.isInteger(p.value) || p.value < 1_000 || p.value > 86_400_000)
      ) {
        throw new Error(`${p.key} must be a whole number of milliseconds from 1000 to 86400000`);
      }
      if (p.key === 'power.inhibitMode' && p.value !== 'block' && p.value !== 'delay') {
        throw new Error('power.inhibitMode must be one of block, delay');
      }
      if (p.key.startsWith('events.retention.')) valueToStore = validateEventRetentionSetting(sink, dataDir, p.key, p.value);
      const whyUnknown = whyUnknownSetting(p.key);
      if (whyUnknown) throw new Error(whyUnknown);
      if (run) {
        setForRun(daemon, run, p.key, valueToStore);
        engine.tellSettings();
        return { ok: true, isOfConnection: true };
      }
      sink.setSetting(p.key, valueToStore);
      const ofFormerService = (p.isOtherService ? settingsOfChoice(p.key) : []).filter((key) => sink.deleteSetting(key));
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
      for (const key of ofFormerService) {
        notifySettingChanged(key, undefined);
        syncClusterSetting(key, undefined);
      }
      if (p.key.startsWith('remote.relay')) {
        await reconcileRelayReachability();
      }
      engine.tellSettings();
      return { ok: true };
    }),
  });

  ctx.registerRpc({
    method: 'modules.list',
    riskClass: 'read',
    description: 'List active built-in modules and available opt-in modules',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const active = new Map(registry.listManifests().map((manifest) => [manifest.id, manifest]));
      const builtIn = [...active.values()].filter(({ id }) => !optInMap.has(id)).map((manifest) => ({ ...manifest, enabled: true, builtIn: true }));
      // Each keeps its place when it is switched on or off. In a list that is open its row would otherwise jump, and the next press would hit another.
      const optIn = [...optInMap.values()].map(({ manifest }) => {
        const running = active.get(manifest.id);
        const bootError = running ? undefined : failedBootModules.get(manifest.id);
        return {
          ...(running ?? manifest),
          // The name by which it was found and switched on.
          name: manifest.name,
          description: manifest.description,
          enabled: running !== undefined,
          builtIn: false,
          ...(bootError !== undefined ? { bootError } : {}),
        };
      });
      return { modules: [...builtIn, ...optIn] };
    },
  });

  ctx.registerRpc({
    method: 'modules.setEnabled',
    riskClass: 'admin',
    description: 'Enable or disable an opt-in module live',
    inputSchema: z.object({ moduleId: z.string().min(1), enabled: z.boolean() }),
    handler: async (p) => {
      const entry = optInMap.get(p.moduleId);
      if (!entry) throw new Error(`There is no module "${p.moduleId}".`);
      return withKeyedLock(moduleLifecycleLocks, p.moduleId, async () => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('GoodVibes is stopping.');
        }
        if (p.enabled) {
          assertModuleAllowedByManagedPolicy(p.moduleId);
          await registry.ensureRegistered(p.moduleId, () => createContainedOptInModule(entry));
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            await registry.unregister(p.moduleId).catch(() => {});
            throw new Error('GoodVibes is stopping.');
          }
          failedBootModules.delete(p.moduleId);
          const enabledSet = new Set(getEnabledModules());
          enabledSet.add(p.moduleId);
          const nextEnabled = [...enabledSet];
          sink.setSetting('modules.enabled', nextEnabled);
          notifySettingChanged('modules.enabled', nextEnabled);
          syncClusterFeature(p.moduleId, true);
          if (p.moduleId === 'mod-remote-access') {
            await reconcileRelayReachability();
          }
        } else {
          await switchOff(p.moduleId);
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            throw new Error('GoodVibes is stopping.');
          }
          failedBootModules.delete(p.moduleId);
          const enabledSet = new Set(getEnabledModules());
          enabledSet.delete(p.moduleId);
          const nextEnabled = [...enabledSet];
          sink.setSetting('modules.enabled', nextEnabled);
          notifySettingChanged('modules.enabled', nextEnabled);
          syncClusterFeature(p.moduleId, false);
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
        engine.tellSettings();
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
    description: 'Inspect daemon status, active managed policy summary, vault key storage status, DB diagnostics, plugin posture, and the unexpected errors GoodVibes went on after',
    inputSchema: z.object({}).optional(),
    handler: async () => ({ ...buildDaemonHealthPayload(), unexpectedErrors: unexpectedErrors.list() }),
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
    handler: async () => bootRollback.status(),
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
    method: 'fleet.watch',
    riskClass: 'read',
    description: 'Look for agent programs that run on this computer outside GoodVibes. The answer comes when that is done. With waitMs GoodVibes goes on looking until then, for as long as an app shows its agents, and tells every app when one begins or ends',
    inputSchema: z.object({ waitMs: z.number().int().min(0).max(30_000).optional() }).optional(),
    handler: async (p, call): Promise<{ readonly isWatched: boolean }> => {
      if (isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) return { isWatched: false };
      await (p?.waitMs ? outsidePrograms.watch(p.waitMs, call?.signal) : outsidePrograms.look());
      return { isWatched: outsidePrograms.canLook };
    },
  });

  ctx.registerRpc({
    method: 'fleet.status',
    riskClass: 'read',
    description: 'Return fleet process status, aggregate usage, and paused sessions',
    inputSchema: z.object({ includeBackground: z.boolean().optional() }).optional(),
    handler: async (p) => {
      const caller = requestPrincipalStorage.getStore();
      const isPeer = isPeerPrincipal(caller);
      if (!isRestrictedDevicePrincipal(caller)) outsidePrograms.lookBeside();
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
      return { nodes: agentRows(nodes), aggregate, pausedSessions };
    },
  });
}
