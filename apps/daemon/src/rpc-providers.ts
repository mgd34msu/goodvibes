import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { DriverIdSchema, effortSettingKey, joinCommandLine, type DriverId, type ModuleContext, type ProgramModels, unrefTimer } from '@goodvibes/contracts';
import { assertProviderDriverCompatible, type AgentDriver } from '@goodvibes/driver-core';
import {
  BUILTIN_PROVIDERS,
  createOpenAiCodexPkceFlow,
  exchangeOpenAiCodexAuthCode,
  parseOpenAiCodexCallbackInput,
  pollCopilotDeviceAuth,
  pollDeviceCodeOAuth,
  startCopilotDeviceAuth,
  startDeviceCodeOAuth,
  SUBSCRIPTION_PROVIDERS,
  type ModelCatalogRecord,
} from '@goodvibes/driver-native';
import { endpointKind } from '@goodvibes/judgment';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertWithinWorkspace, discoverLocalOpenAiRuntimes, ensurePrivateSafeTmpCwd, isCloudMetadataHost } from '@goodvibes/sandbox';
import {
  buildMcpOAuthPkceAuthorization,
  canonicalizeMcpPinEndpoint,
  canonicalToolSchemaHash,
  discoverAuthorizationServerMetadata,
  discoverProtectedResourceMetadata,
  exchangeMcpOAuthCode,
  McpHttpClient,
  mcpOAuthSecretKey,
  McpStdioPluginClient,
  oauthTokenMatchesServerUrl,
  readRegularFileNoFollow,
  registerMcpOAuthClient,
  RESERVED_BUILTIN_PROVIDER_IDS,
  resolveMcpPinEndpoint,
  validateMcpOAuthRedirectUri,
  type McpOAuthClientRegistration,
  type McpOAuthTokenRecord,
  type PinnableMcpTool,
} from '@goodvibes/tools-core';
import {
  bindDualStackLoopbackCallbackServer, buildDefaultExportRedactionContext,
  cleanRpcOutputForPrincipal,
  getPrincipalRedactionContext,
  isAdminPrincipal, isPeerPrincipal,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  requestPrincipalStorage,
  requestRpcTransportStorage,
  sanitizeDriverStatusesForPrincipal,
  validateWorkspacePath,
} from './auth-principals.ts';
import {
  isProgramSignIn,
  type ActiveSubscriptionFlow,
  type DaemonContext,
  type PendingMcpOAuthFlow,
  type ProgramSignIn,
} from './daemon-context.ts';
import { savedMcpFolder } from './daemon-migrations.ts';
import {
  findUntrustedMcpSecretRef,
  normalizeMcpUrlForComparison,
  resolveMcpRecordSecretRefs,
  runWithMcpServerLock,
  valueContainsMcpSecretRef,
} from './mcp-manager.ts';
import {
  emitPluginChangedEvent,
  registerPluginAdminRpcs,
  sanitizeRenderedPanelForRpc,
} from './rpc-plugin-admin.ts';
import { programProfileId } from './turn-driver.ts';
import { projectFolderFor } from './work-project.ts';

const mcpOAuthFlowMeta = new WeakMap<
  PendingMcpOAuthFlow,
  {
    readonly existedAtStart: boolean;
    readonly expectedServerUrl: string;
    readonly allowHttp?: boolean | undefined;
    readonly approvedPrivateHosts?: ReadonlySet<string> | undefined;
  }
>();

const MAX_SUBSCRIPTION_FLOWS = 64;
const TERMINAL_SUBSCRIPTION_FLOW_RETENTION_MS = 5 * 60 * 1000;

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export interface SubscriptionOAuthHooks {
  readonly exchangeOpenAiCodexAuthCode?: typeof exchangeOpenAiCodexAuthCode | undefined;
  readonly startCopilotDeviceAuth?: typeof startCopilotDeviceAuth | undefined;
  readonly pollCopilotDeviceAuth?: typeof pollCopilotDeviceAuth | undefined;
  readonly pollDeviceCodeOAuth?: typeof pollDeviceCodeOAuth | undefined;
}

export function registerProviderRpcs(
  ctx: ModuleContext,
  daemon: DaemonContext,
  oauthHooks?: SubscriptionOAuthHooks,
): void {
  const exchangeOpenAiCodexAuthCodeFn = oauthHooks?.exchangeOpenAiCodexAuthCode ?? exchangeOpenAiCodexAuthCode;
  const startCopilotDeviceAuthFn = oauthHooks?.startCopilotDeviceAuth ?? startCopilotDeviceAuth;
  const pollCopilotDeviceAuthFn = oauthHooks?.pollCopilotDeviceAuth ?? pollCopilotDeviceAuth;
  const pollDeviceCodeOAuthFn = oauthHooks?.pollDeviceCodeOAuth ?? pollDeviceCodeOAuth;
  const {
    allowThirdPartyPlugins,
    daemonShutdownAbort,
    secrets,
    sink,
    policy,
    engine,
    tools,
    drivers,
    nativeDriver,
    harnessProviderService,
    programSetups,
    pluginHost,
    live,
    activeSubscriptionFlows,
    cleanupSubscriptionFlow,
    pendingMcpOAuthFlows,
    mcpClients,
    mcpServerLocks,
    mcpPinStore,
    assertDriverAllowedByManagedPolicy,
    notifySettingChanged,
    syncClusterSetting,
  } = daemon;

  ctx.registerRpc({
    method: 'providers.list',
    riskClass: 'read',
    description: 'List all built-in and plugin-registered native model providers and live configuration status',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const baseProviders = nativeDriver
        ? (await nativeDriver.listProvidersAsync()).map(({ account: _account, ...p }) => p)
        : BUILTIN_PROVIDERS.map((p) => ({ ...p, configured: false }));
      const seenIds = new Set([...baseProviders.map((p) => p.id.toLowerCase()), ...RESERVED_BUILTIN_PROVIDER_IDS]);
      const pluginProviders = pluginHost.listProviders()
        .filter((p) => !seenIds.has(p.name.toLowerCase()))
        .map((p) => {
          const defaultModels = p.models
            .map((m) => {
              if (typeof m === 'string') return m;
              if (m && typeof m === 'object' && !Array.isArray(m)) {
                const rec = m as Record<string, unknown>;
                if (typeof rec['id'] === 'string') return rec['id'];
                if (typeof rec['name'] === 'string') return rec['name'];
              }
              return '';
            })
            .filter((s) => s.length > 0);
          return {
            id: p.name,
            name: `${p.name} (plugin:${p.pluginId})`,
            protocol: (typeof p.config['protocol'] === 'string' ? p.config['protocol'] : 'openai-compatible') as 'openai-compatible',
            baseUrl: p.baseURL,
            apiKeyEnv: typeof p.config['apiKeyEnv'] === 'string' ? p.config['apiKeyEnv'] : '',
            defaultModels,
            configured: true,
            pluginId: p.pluginId,
          };
        });
      const programs = sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
      return {
        // The models of a provider given to an outside program are the program's.
        providers: [
          ...baseProviders.map((p) => ({
            ...p,
            ...(SUBSCRIPTION_PROVIDERS.has(p.id) ? { accountModelsOnly: true } : {}),
            ...((programs[p.id.toLowerCase()] ?? 'native') === 'native' ? {} : { defaultModels: [] }),
          })),
          ...pluginProviders,
        ],
      };
    },
  });

  const isDriverAllowedByManagedPolicy = (driverId: DriverId): boolean => {
    try {
      assertDriverAllowedByManagedPolicy(driverId);
      return true;
    } catch {
      return false;
    }
  };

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
      if (p?.driverId) {
        assertDriverAllowedByManagedPolicy(p.driverId);
      }
      const targets = p?.driverId
        ? [drivers.get(p.driverId)].filter((d): d is AgentDriver => Boolean(d && !d.e2eTestingPaused))
        : drivers.list().filter((d) => typeof d.probeUsage === 'function' && !d.e2eTestingPaused && isDriverAllowedByManagedPolicy(d.id));
      const results = await Promise.all(
        targets.map((d) => harnessProviderService.getUsage(d.id, { profileId: p?.profileId, forceRefresh: p?.forceRefresh })),
      );
      return { usage: results };
    },
  });

  ctx.registerRpc({
    method: 'drivers.setup',
    riskClass: 'read',
    description: 'What is installed of the programs GoodVibes can install and update, whether there is a newer version, and what is being done about it',
    inputSchema: z.object({ driverId: DriverIdSchema.optional() }).optional(),
    handler: async (p) => {
      const ids = p?.driverId ? [p.driverId] : drivers.list().map((d) => d.id).filter(isDriverAllowedByManagedPolicy);
      const programs = await Promise.all(ids.map((id) => programSetups.read(id)));
      return { programs: programs.filter((program) => program !== undefined) };
    },
  });

  ctx.registerRpc({
    method: 'drivers.install',
    riskClass: 'admin',
    description: "Install an outside program with the model provider's own installer",
    inputSchema: z.object({ driverId: DriverIdSchema }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      return programSetups.install(p.driverId);
    },
  });

  ctx.registerRpc({
    method: 'drivers.update',
    riskClass: 'admin',
    description: 'Update an outside program by itself or with the package manager it was installed with',
    inputSchema: z.object({ driverId: DriverIdSchema }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      return programSetups.update(p.driverId);
    },
  });

  ctx.registerRpc({
    method: 'drivers.cancelInstall',
    riskClass: 'admin',
    description: 'Stop the installation of an outside program',
    inputSchema: z.object({ driverId: DriverIdSchema }),
    handler: async (p) => ({ cancelled: programSetups.cancel(p.driverId) }),
  });

  ctx.registerRpc({
    method: 'drivers.removeCopy',
    riskClass: 'admin',
    description: 'Remove the copy of an outside program that GoodVibes keeps for itself',
    inputSchema: z.object({ driverId: DriverIdSchema }),
    handler: async (p) => {
      await programSetups.removeOwnCopy(p.driverId);
      return { removed: true };
    },
  });

  ctx.registerRpc({
    method: 'drivers.models',
    riskClass: 'read',
    description: 'List the models an outside program has for its signed-in account, with their thinking levels',
    inputSchema: z.object({
      driverId: DriverIdSchema,
      acpAgentId: z.string().trim().min(1).max(64).optional(),
      profileId: z.string().min(1).optional(),
      /** The last list, at once and without asking the program. */
      saved: z.boolean().optional(),
      forceRefresh: z.boolean().optional(),
    }),
    handler: async (p): Promise<ProgramModels> => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      const account = { acpAgentId: p.acpAgentId, profileId: p.profileId ?? programProfileId(sink, p.driverId) };
      const list = p.saved
        ? harnessProviderService.savedModels(p.driverId, account)
        : await harnessProviderService.getModels(p.driverId, { ...account, forceRefresh: p.forceRefresh });
      const effort = sink.getSetting<string | null>(effortSettingKey(p.driverId, p.acpAgentId), null)
        ?? sink.getSetting<string | null>('model.reasoningEffort', null);
      return effort ? { ...list, effort } : list;
    },
  });

  /**
   * A provider given to an outside program offers that program's models. Its list replaces the
   * provider's own, and a list that is due is asked for once more in the background.
   */
  const withProgramsModels = <T extends { readonly models: readonly ModelCatalogRecord[] }>(catalog: T, onlyProvider?: string): T => {
    const programs = Object.entries(sink.getSetting<Record<string, DriverId>>('drivers.providers', {}))
      .filter(([provider, driverId]) => driverId !== 'native' && (!onlyProvider || onlyProvider.toLowerCase() === provider));
    if (programs.length === 0) return catalog;
    const given = new Set(programs.map(([provider]) => provider));
    return {
      ...catalog,
      models: [
        ...catalog.models.filter((model) => !given.has(model.provider.toLowerCase())),
        ...programs.flatMap(([provider, driverId]) => {
          const account = { profileId: programProfileId(sink, driverId) };
          const list = harnessProviderService.savedModels(driverId, account);
          if (list.stale) void harnessProviderService.getModels(driverId, account).catch(() => {});
          return list.models
            .filter((model) => model.providerId === undefined || model.providerId === provider)
            .map((model): ModelCatalogRecord => ({
              id: model.id.startsWith(`${provider}/`) ? model.id : `${provider}/${model.id}`,
              rawId: model.id,
              bareModelName: model.id,
              provider,
              displayName: model.displayName,
              pricingTier: 'subscription',
              qualityTier: 'unknown',
              source: 'live',
              available: true,
            }));
        }),
      ],
    };
  };

  ctx.registerRpc({
    method: 'drivers.auth.status',
    riskClass: 'read',
    description: 'Probe live CLI harness authentication status (e.g. claude auth status --json / codex account/read)',
    inputSchema: z.object({
      driverId: DriverIdSchema,
      profileId: z.string().min(1).optional(),
    }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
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
      assertDriverAllowedByManagedPolicy(p.driverId);
      return harnessProviderService.startAuthLogin(p.driverId, {
        method: p.method,
        profileId: p.profileId,
        remote: p.remote,
      });
    },
  });

  ctx.registerRpc({
    method: 'drivers.auth.flow',
    riskClass: 'admin',
    description: 'Inspect an in-progress or recently finished CLI harness OAuth login flow snapshot',
    inputSchema: z.object({
      driverId: DriverIdSchema,
      flowId: z.string().min(1),
    }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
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
      assertDriverAllowedByManagedPolicy(p.driverId);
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
      assertDriverAllowedByManagedPolicy(p.driverId);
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
      assertDriverAllowedByManagedPolicy(p.driverId);
      return harnessProviderService.logoutAuth(p.driverId, p.profileId);
    },
  });

  ctx.registerRpc({
    method: 'tools.list',
    riskClass: 'read',
    description: 'List all registered agent tools (built-in, opt-in modules, plugins, and MCP servers)',
    inputSchema: z.object({ directOnly: z.boolean().optional() }).optional(),
    handler: async (p) => {
      const list = p?.directOnly ? tools.listDirectTools() : tools.list();
      return {
        tools: list.map((t) => ({
          name: t.name,
          riskClass: t.riskClass,
          description: t.description,
          exposure: t.exposure ?? 'direct',
          ...(t.exposureReason ? { exposureReason: t.exposureReason } : {}),
        })),
      };
    },
  });

  ctx.registerRpc({
    method: 'mcp.servers.list',
    riskClass: 'read',
    description: 'List connected and persisted offline/reconnecting out-of-process MCP servers and their pinned tool digests',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const secretValues = daemon.secretValuesProvider();
      const formatRedactedTarget = (
        url: string | null | undefined,
        command: readonly string[] | null | undefined,
      ): string => {
        if (url) return redactLocalText(url, secretValues);
        return redactLocalText(joinCommandLine(command ?? []), secretValues);
      };

      const servers: Array<{
        readonly id: string;
        readonly transport: 'stdio' | 'http' | 'sse';
        readonly target: string;
        /** The folder of the only project it is for; absent when it is for every project. */
        readonly project?: string | undefined;
        readonly status: 'connected' | 'reconnecting' | 'offline';
        readonly lastError?: string | undefined;
        readonly lastAttemptAt?: number | undefined;
        readonly nextRetryAt?: number | undefined;
        readonly attemptCount: number;
        readonly changedTools?: readonly string[] | undefined;
        readonly toolCount: number;
        readonly tools: readonly string[];
        readonly digest: string;
      }> = [];

      for (const [id, entry] of mcpClients.entries()) {
        const connState = daemon.mcpServerStates?.get(id);
        entry.client.checkIsAlive(30_000);
        servers.push({
          id,
          transport: entry.client.config.transport ?? (entry.client.config.url ? 'http' : 'stdio'),
          target: formatRedactedTarget(entry.client.config.url, entry.client.config.command),
          ...(entry.project ? { project: entry.project } : {}),
          status: connState?.status ?? 'connected',
          ...(connState?.lastError !== undefined ? { lastError: connState.lastError } : {}),
          ...(connState?.lastAttemptAt !== undefined ? { lastAttemptAt: connState.lastAttemptAt } : {}),
          ...(connState?.nextRetryAt !== undefined ? { nextRetryAt: connState.nextRetryAt } : {}),
          ...(connState?.changedTools ? { changedTools: connState.changedTools } : {}),
          attemptCount: connState?.attemptCount ?? 0,
          toolCount: entry.toolNames.length,
          tools: entry.toolNames,
          digest: entry.client.getToolsDigest() ?? '',
        });
      }

      if (sink.db && !sink.isClosed()) {
        let persistedRows: Array<{
          readonly id: string;
          readonly transport: string;
          readonly command_json: string | null;
          readonly url: string | null;
          readonly expected_digest: string | null;
          readonly project: string;
        }> = [];
        try {
          persistedRows = sink.db
            .query<
              {
                id: string;
                transport: string;
                command_json: string | null;
                url: string | null;
                expected_digest: string | null;
                project: string;
              },
              []
            >('SELECT id, transport, command_json, url, expected_digest, project FROM mcp_servers')
            .all();
        } catch {
          persistedRows = [];
        }
        for (const row of persistedRows) {
          if (mcpClients.has(row.id)) continue;
          let cmd: string[] | undefined;
          if (row.command_json) {
            try {
              const parsedCmd = JSON.parse(row.command_json) as unknown;
              if (Array.isArray(parsedCmd)) {
                cmd = parsedCmd.filter((item): item is string => typeof item === 'string');
              }
            } catch {
              // ignore malformed stored command JSON
            }
          }
          const connState = daemon.mcpServerStates?.get(row.id);
          const status: 'reconnecting' | 'offline' =
            connState?.status === 'reconnecting' ? 'reconnecting' : 'offline';
          const transport: 'stdio' | 'http' | 'sse' =
            row.transport === 'sse' ? 'sse' : row.transport === 'http' ? 'http' : 'stdio';
          servers.push({
            id: row.id,
            transport,
            target: formatRedactedTarget(row.url, cmd),
            ...(row.project ? { project: row.project } : {}),
            status,
            ...(connState?.lastError !== undefined ? { lastError: connState.lastError } : {}),
            ...(connState?.lastAttemptAt !== undefined ? { lastAttemptAt: connState.lastAttemptAt } : {}),
            ...(connState?.nextRetryAt !== undefined ? { nextRetryAt: connState.nextRetryAt } : {}),
            ...(connState?.changedTools ? { changedTools: connState.changedTools } : {}),
            attemptCount: connState?.attemptCount ?? 0,
            toolCount: 0,
            tools: [],
            digest: row.expected_digest ?? '',
          });
        }
      }

      return { servers };
    },
  });

  ctx.registerRpc({
    method: 'mcp.servers.add',
    riskClass: 'admin',
    description: 'Connect an out-of-process stdio or HTTP MCP server, persist config, and register its tools',
    inputSchema: z.object({
      id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
      transport: z.enum(['stdio', 'http', 'sse']).optional(),
      command: z.array(z.string().min(1)).optional(),
      url: z.string().url().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      cwd: z.string().optional(),
      useBubblewrap: z.boolean().optional(),
      boundary: z.enum(['host-allowed', 'required']).optional(),
      isolateNetwork: z.boolean().optional(),
      expectedToolsDigest: z.string().optional(),
      project: z.string().optional().describe('Folder of the only project that gets its tools; empty for every project'),
      replace: z.boolean().optional().describe('Change the saved server; what is not named stays as it is'),
      copyOf: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional().describe('Take everything that is not named from this saved server'),
    }),
    handler: async (p) => daemon.connectAndPersistMcpServer({
      ...p,
      ...(p.project ? { project: projectFolderFor(sink, validateWorkspacePath(p.project)) } : {}),
      keepsTheRest: true,
    }),
  });

  /** The name for a server of this project's .mcp.json; nothing when it is there and connected. */
  const nameForProjectServer = (id: string, project: string): string | undefined => {
    const folder = basename(project).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 24) || 'project';
    for (let count = 0; ; count += 1) {
      const ending = count === 0 ? '' : `-${folder}${count === 1 ? '' : `-${count}`}`;
      const name = `${id.slice(0, 64 - ending.length)}${ending}`;
      const saved = sink.db.query<{ project: string }, [string]>('SELECT project FROM mcp_servers WHERE id = ?').get(name);
      const connected = mcpClients.get(name);
      if (!saved && !connected) return name;
      const owner = connected ? connected.project : saved?.project;
      if (!owner || owner === project) return connected ? undefined : name;
    }
  };

  ctx.registerRpc({
    method: 'mcp.servers.importProjectConfig',
    riskClass: 'admin',
    description: 'Load and connect MCP servers declared in a workspace .mcp.json file',
    inputSchema: z.object({ workspaceRoot: z.string().min(1) }),
    handler: async (p) => {
      const safeRoot = validateWorkspacePath(p.workspaceRoot);
      const cfgPath = assertWithinWorkspace(safeRoot, '.mcp.json');
      try {
        const lst = lstatSync(cfgPath);
        if (lst.isSymbolicLink()) {
          throw new Error('Refused symlinked .mcp.json');
        }
        if (!lst.isFile() || lst.size > 256 * 1024) {
          throw new Error('.mcp.json must be a regular file under 256 KB');
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return { imported: [], warnings: ['No .mcp.json found in workspace'] };
        }
        throw err;
      }
      const rawCfgText = readRegularFileNoFollow(cfgPath, 256 * 1024).toString('utf8');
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
      const parsedCfg = ProjectMcpConfigSchema.parse(JSON.parse(rawCfgText));
      const imported: string[] = [];
      const warnings: string[] = [];
      const project = projectFolderFor(sink, safeRoot);
      for (const [id, spec] of Object.entries(parsedCfg.mcpServers ?? {})) {
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
          warnings.push(`Skipped invalid MCP server ID "${id}"`);
          continue;
        }
        if (spec.url !== undefined) {
          let parsedSpecUrl: URL;
          try {
            parsedSpecUrl = new URL(spec.url);
          } catch {
            warnings.push(`${id}: skipped invalid MCP URL`);
            continue;
          }
          if ((parsedSpecUrl.protocol !== 'http:' && parsedSpecUrl.protocol !== 'https:') || valueContainsMcpSecretRef(spec.url)) {
            warnings.push(`${id}: refused untrusted .mcp.json URL scheme; only http(s) endpoints are allowed`);
            continue;
          }
        }
        const secretHeaderKey = findUntrustedMcpSecretRef(spec.headers);
        if (secretHeaderKey !== null) {
          warnings.push(
            `${id}: refused untrusted .mcp.json secret reference in header "${secretHeaderKey}"; bind vault/external secrets explicitly via mcp.servers.add`,
          );
          continue;
        }
        const secretEnvKey = findUntrustedMcpSecretRef(spec.env);
        if (secretEnvKey !== null) {
          warnings.push(
            `${id}: refused untrusted .mcp.json secret reference in env "${secretEnvKey}"; bind vault/external secrets explicitly via mcp.servers.add`,
          );
          continue;
        }
        const name = nameForProjectServer(id, project);
        if (name === undefined) continue;
        try {
          const command = spec.command ? [spec.command, ...(spec.args ?? [])] : undefined;
          await daemon.connectAndPersistMcpServer({
            id: name,
            transport: spec.url ? 'http' : 'stdio',
            command,
            url: spec.url,
            headers: spec.headers,
            env: spec.env,
            cwd: safeRoot,
            project,
            useBubblewrap: true,
          });
          imported.push(name);
          if (name !== id) warnings.push(`${id}: saved as ${name}, because another project has a server called ${id}`);
        } catch (err) {
          warnings.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      return { imported, warnings };
    },
  });

  ctx.registerRpc({
    method: 'mcp.servers.reconnect',
    riskClass: 'admin',
    description: 'Reconnect a persisted or offline out-of-process MCP server on demand',
    inputSchema: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/) }),
    handler: async (p) => daemon.reconnectMcpServer(p.id),
  });

  ctx.registerRpc({
    method: 'mcp.servers.remove',
    riskClass: 'admin',
    description: 'Disconnect an MCP server, remove persisted config & secrets, and unregister its tools',
    inputSchema: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/) }),
    handler: async (p) => runWithMcpServerLock(mcpServerLocks, p.id, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      daemon.cancelMcpReconnect?.(p.id);
      daemon.mcpServerStates?.delete(p.id);
      for (const [st, flow] of [...pendingMcpOAuthFlows.entries()]) {
        if (flow.serverId === p.id) pendingMcpOAuthFlows.delete(st);
      }
      const dbDeleted = sink.db.query('DELETE FROM mcp_servers WHERE id = ?').run(p.id).changes > 0;
      const headersDeleted = secrets.delete(`mcp.${p.id}.headers`);
      const envDeleted = secrets.delete(`mcp.${p.id}.env`);
      const oauthDeleted = secrets.delete(mcpOAuthSecretKey(p.id));
      const secretsDeleted = headersDeleted || envDeleted || oauthDeleted;
      const entry = mcpClients.get(p.id);
      if (!entry) return { removed: dbDeleted || secretsDeleted };
      mcpClients.delete(p.id);
      for (const name of entry.toolNames) tools.unregister(name);
      // A removed server goes at once, also from a program whose turn is left running.
      daemon.execution?.mcpGateway.revokeByServer(p.id);
      await daemon.evictExternalDriverSessionsForMcpChange();
      await entry.client.stop().catch(() => {});
      return { removed: true };
    }),
  });

  ctx.registerRpc({
    method: 'mcp.repin',
    riskClass: 'admin',
    description: 'Explicitly repin MCP tool schemas for a server after reviewing schema drift',
    inputSchema: z.object({
      id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
      endpoint: z.string().min(1).optional(),
      tools: z.array(z.object({
        name: z.string().min(1),
        description: z.string().optional(),
        inputSchema: z.unknown().optional(),
        annotations: z.unknown().optional(),
        outputSchema: z.unknown().optional(),
        title: z.string().optional(),
        _meta: z.unknown().optional(),
      })).optional(),
      reconnect: z.boolean().optional(),
    }),
    handler: async (p) => runWithMcpServerLock(mcpServerLocks, p.id, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const liveClient = mcpClients.get(p.id);
        const persisted = sink.db.query<{
          id: string;
          transport: string;
          command_json: string | null;
          url: string | null;
          cwd: string;
          use_bubblewrap: number;
          boundary: string | null;
          isolate_network: number;
          expected_digest: string | null;
          explicit_tools_pin: number;
          updated_at: number;
        }, [string]>(
          'SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin, updated_at FROM mcp_servers WHERE id = ?',
        ).get(p.id);

        const transport: 'stdio' | 'http' | 'sse' =
          liveClient?.client.config.transport
          ?? (persisted?.transport === 'sse' ? 'sse' : persisted?.transport === 'http' ? 'http' : 'stdio');
        const savedFolder = savedMcpFolder(liveClient?.client.config.cwd ?? persisted?.cwd);
        const url = liveClient?.client.config.url ?? persisted?.url ?? undefined;
        const command = liveClient?.client.config.command
          ?? (persisted?.command_json ? (JSON.parse(persisted.command_json) as string[]) : undefined);
        const persistedBoundary: 'host-allowed' | 'required' | undefined =
          persisted?.boundary === 'required' || persisted?.boundary === 'host-allowed'
            ? persisted.boundary
            : undefined;

        const configuredEndpoint =
          liveClient
            ? canonicalizeMcpPinEndpoint(liveClient.client.getPinEndpoint())
            : persisted && (url || (command && command.length > 0))
              ? resolveMcpPinEndpoint({
                  transport,
                  ...(url !== undefined ? { url } : {}),
                  ...(command !== undefined ? { command } : {}),
                })
              : undefined;

        let resolvedEndpoint = p.endpoint
          ? canonicalizeMcpPinEndpoint(p.endpoint)
          : configuredEndpoint
            ?? resolveMcpPinEndpoint({
                transport,
                ...(url !== undefined ? { url } : {}),
                ...(command !== undefined ? { command } : {}),
              });

        const canReconnect = Boolean((liveClient || persisted) && (url || (command && command.length > 0)));
        if (p.reconnect === true && !canReconnect) {
          throw new Error(`Cannot reconnect MCP server "${p.id}": server is neither connected nor persisted`);
        }
        if (
          p.endpoint !== undefined
          && configuredEndpoint !== undefined
          && resolvedEndpoint !== configuredEndpoint
        ) {
          throw new Error(
            `Refused mcp.repin for "${p.id}": explicit endpoint "${resolvedEndpoint}" does not match configured server endpoint "${configuredEndpoint}"`,
          );
        }

        const liveHeaders = liveClient?.client.config.headers;
        let liveEnv: Record<string, string> | undefined;
        if (liveClient?.client.config.env) {
          const clean: Record<string, string> = {};
          for (const [k, v] of Object.entries(liveClient.client.config.env)) {
            if (typeof v === 'string') clean[k] = v;
          }
          if (Object.keys(clean).length > 0) liveEnv = clean;
        }

        let toolsToPin: PinnableMcpTool[] = [];
        if (p.tools !== undefined) {
          toolsToPin = p.tools.map((t) => ({
            name: t.name,
            ...(t.description !== undefined ? { description: t.description } : {}),
            ...(t.inputSchema !== undefined ? { inputSchema: t.inputSchema } : {}),
            ...(t.annotations !== undefined ? { annotations: t.annotations } : {}),
            ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
            ...(t.title !== undefined ? { title: t.title } : {}),
            ...(t._meta !== undefined ? { _meta: t._meta } : {}),
          }));
        } else {
          // Probe live schemas from the server without pinStore so drifted schemas can be explicitly re-pinned
          if (!url && (!command || command.length === 0)) {
            throw new Error(`Cannot repin MCP server "${p.id}": provide explicit tools or configure/connect the server first`);
          }
          const savedHeadersRaw = secrets.get(`mcp.${p.id}.headers`);
          const savedEnvRaw = secrets.get(`mcp.${p.id}.env`);
          let savedHeaders: Record<string, string> | undefined;
          let savedEnv: Record<string, string> | undefined;
          if (savedHeadersRaw) {
            try { savedHeaders = JSON.parse(savedHeadersRaw) as Record<string, string>; } catch { /* ignore */ }
          }
          if (savedEnvRaw) {
            try { savedEnv = JSON.parse(savedEnvRaw) as Record<string, string>; } catch { /* ignore */ }
          }
          const resolvedHeaders = await resolveMcpRecordSecretRefs(secrets, p.id, savedHeaders ?? liveHeaders, 'header');
          const resolvedEnv = await resolveMcpRecordSecretRefs(secrets, p.id, savedEnv ?? liveEnv, 'env');
          const oauthKeySuffix = mcpOAuthSecretKey(p.id).slice('GOODVIBES_MCP_OAUTH_'.length);
          const loadLatestOAuthToken = (): McpOAuthTokenRecord | undefined => {
            const raw = secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
            if (!raw) return undefined;
            try {
              return JSON.parse(raw) as McpOAuthTokenRecord;
            } catch {
              return undefined;
            }
          };
          const savedOAuthToken = loadLatestOAuthToken() ?? liveClient?.client.config.oauthToken;
          const requireOsContainment = policy.requiresOsContainment();
          const effectiveCwd = savedFolder ?? ensurePrivateSafeTmpCwd('goodvibes-mcp');
          const effectiveBoundary: 'host-allowed' | 'required' | undefined =
            requireOsContainment ? 'required' : (liveClient?.client.config.boundary ?? persistedBoundary);
          const effectiveUseBubblewrap = requireOsContainment
            ? true
            : (liveClient?.client.config.useBubblewrap ?? (persisted ? persisted.use_bubblewrap !== 0 : true));
          const effectiveIsolateNetwork =
            liveClient?.client.config.isolateNetwork ?? (persisted?.isolate_network === 1);
          let probeActive = true;
          const probeClient = transport === 'http' || transport === 'sse'
            ? new McpHttpClient({
                id: p.id,
                transport,
                url,
                headers: resolvedHeaders,
                cwd: effectiveCwd,
                ...(savedOAuthToken ? { oauthToken: savedOAuthToken } : {}),
                onOAuthTokenRefreshed: (refreshed) => {
                  if (!probeActive || !persisted || live.daemonStopped || sink.isClosed()) return;
                  secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, JSON.stringify(refreshed), 'daemon-needed');
                },
                oauthOptions: {
                  ...(daemon.dbPath !== ':memory:' ? { lockDir: join(daemon.dataDir, 'locks') } : {}),
                  loadLatestToken: () => (probeActive ? loadLatestOAuthToken() : undefined),
                },
              })
            : new McpStdioPluginClient({
                id: p.id,
                transport: 'stdio',
                command,
                env: resolvedEnv,
                cwd: effectiveCwd,
                useBubblewrap: effectiveUseBubblewrap,
                boundary: effectiveBoundary,
                isolateNetwork: effectiveIsolateNetwork,
              });
          try {
            await probeClient.start();
            if (!p.endpoint) {
              resolvedEndpoint = canonicalizeMcpPinEndpoint(probeClient.getPinEndpoint());
            }
            toolsToPin = [...(await probeClient.listRawTools())];
          } finally {
            probeActive = false;
            await probeClient.stop().catch(() => {});
          }
        }

        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }

        const priorPinSnapshot = mcpPinStore.snapshotServerPin(p.id, resolvedEndpoint);
        const priorExpectedDigest = persisted?.expected_digest ?? null;
        const priorUpdatedAt = persisted?.updated_at ?? Date.now();

        const pin = mcpPinStore.repinServerToolSchemas(p.id, resolvedEndpoint, toolsToPin);
        const repinnedDigest = createHash('sha256')
          .update(
            JSON.stringify(
              [...toolsToPin]
                .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
                .map((t) => ({ name: t.name, hash: canonicalToolSchemaHash(t) })),
            ),
          )
          .digest('hex');
        if (persisted) {
          // Persist the exact repinned tools digest (never clearing to NULL) so `reconnect: false`
          // keeps both server-level digest pinning and per-tool McpToolPinStore enforcement intact.
          sink.db.query('UPDATE mcp_servers SET expected_digest = ?, updated_at = ? WHERE id = ?').run(repinnedDigest, Date.now(), p.id);
        }

        const nextReconnectCfg = p.reconnect !== false && canReconnect
          ? {
              id: p.id,
              transport,
              ...(url !== undefined ? { url } : {}),
              ...(command !== undefined ? { command } : {}),
              ...(!persisted && liveHeaders !== undefined ? { headers: liveHeaders } : {}),
              ...(!persisted && liveEnv !== undefined ? { env: liveEnv } : {}),
              cwd: savedFolder,
              expectedToolsDigest: repinnedDigest,
              hasExplicitToolsPin: liveClient?.hasExplicitToolsPin ?? (persisted?.explicit_tools_pin === 1),
              useBubblewrap: liveClient?.client.config.useBubblewrap ?? (persisted ? persisted.use_bubblewrap !== 0 : true),
              ...(liveClient?.client.config.boundary ?? persistedBoundary
                ? { boundary: liveClient?.client.config.boundary ?? persistedBoundary }
                : {}),
              isolateNetwork: liveClient?.client.config.isolateNetwork ?? (persisted?.isolate_network === 1),
              persist: Boolean(persisted),
              isPersistedServer: Boolean(persisted),
              replace: true,
            }
          : null;

        if (nextReconnectCfg) {
          try {
            const reconnected = await daemon.connectAndPersistMcpServer(nextReconnectCfg);
            return { ok: true, ...pin, reconnected: true, toolNames: reconnected.toolNames };
          } catch (reconnectErr) {
            try {
              mcpPinStore.restoreServerPin(priorPinSnapshot);
            } catch {
              // Best-effort rollback; preserve original reconnect error
            }
            if (persisted && !sink.isClosed()) {
              try {
                sink.db
                  .query('UPDATE mcp_servers SET expected_digest = ?, updated_at = ? WHERE id = ?')
                  .run(priorExpectedDigest, priorUpdatedAt, p.id);
              } catch {
                // Best-effort rollback
              }
            }
            throw reconnectErr;
          }
        }
        daemon.execution?.mcpGateway.revokeByServer(p.id);
        return { ok: true, ...pin, reconnected: false };
      }),
  });

  ctx.registerRpc({
    method: 'mcp.oauthStart',
    riskClass: 'admin',
    description: 'Start OAuth 2.1 PKCE + RFC 9728/8414/7591 discovery flow for a remote MCP server',
    inputSchema: z.object({
      id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
      serverUrl: z.string().url(),
      redirectUri: z.string().url(),
      scope: z.string().optional(),
      clientId: z.string().min(1).optional(),
      clientName: z.string().min(1).optional(),
      allowHttp: z.boolean().optional(),
      allowPrivateHost: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const validatedRedirectUri = validateMcpOAuthRedirectUri(p.redirectUri);
      const existingLive = mcpClients.get(p.id);
      const existingPersisted = sink.db
        .query<{ transport: string; url: string | null }, [string]>('SELECT transport, url FROM mcp_servers WHERE id = ?')
        .get(p.id);
      const existedAtStart = Boolean(existingLive || existingPersisted);
      const existingUrlRaw = existingLive?.client.config.url ?? existingPersisted?.url ?? undefined;
      if (existedAtStart) {
        const existingTransport = existingLive?.client.config.transport ?? existingPersisted?.transport;
        if (existingTransport !== 'http' && existingTransport !== 'sse') {
          throw new Error(
            `Refused mcp.oauthStart for "${p.id}": server uses non-HTTP transport "${existingTransport ?? 'unknown'}"`,
          );
        }
        const existingUrl = normalizeMcpUrlForComparison(existingUrlRaw);
        const requestedUrl = normalizeMcpUrlForComparison(p.serverUrl);
        if (existingUrl && requestedUrl !== existingUrl) {
          throw new Error(
            `Refused mcp.oauthStart for "${p.id}": serverUrl "${requestedUrl}" does not match configured server URL "${existingUrl}"`,
          );
        }
      }
      const expectedServerUrl = normalizeMcpUrlForComparison(existingUrlRaw ?? p.serverUrl);
      let approvedPrivateHosts: ReadonlySet<string> | undefined;
      if (p.allowPrivateHost) {
        const parsedServer = new URL(p.serverUrl);
        const serverHostLower = parsedServer.hostname.toLowerCase();
        if (isCloudMetadataHost(serverHostLower)) {
          throw new Error(`Refused cloud metadata OAuth URL "${p.serverUrl}"`);
        }
        approvedPrivateHosts = new Set<string>([serverHostLower]);
      }
      const fetchOpts = {
        ...(p.allowHttp ? { allowHttp: true } : {}),
        ...(approvedPrivateHosts ? { approvedPrivateHosts } : {}),
      };
      const prm = await discoverProtectedResourceMetadata(p.serverUrl, fetchOpts);
      if (existingUrlRaw && !oauthTokenMatchesServerUrl(prm.resource, existingUrlRaw)) {
        throw new Error(
          `Refused mcp.oauthStart for "${p.id}": discovered OAuth resource "${prm.resource}" does not match configured server URL "${expectedServerUrl}"`,
        );
      }
      if (!oauthTokenMatchesServerUrl(prm.resource, p.serverUrl)) {
        throw new Error(
          `Refused mcp.oauthStart for "${p.id}": discovered OAuth resource "${prm.resource}" does not match requested server URL "${normalizeMcpUrlForComparison(p.serverUrl)}"`,
        );
      }
      const authServerUrl = prm.authorization_servers[0];
      if (!authServerUrl) {
        throw new Error(`Protected resource metadata for "${p.serverUrl}" returned no authorization_servers`);
      }
      const asMetadata = await discoverAuthorizationServerMetadata(authServerUrl, fetchOpts);
      let registration: McpOAuthClientRegistration;
      if (p.clientId) {
        registration = {
          clientId: p.clientId,
          tokenEndpointAuthMethod: 'none',
          redirectUris: [validatedRedirectUri],
        };
      } else {
        registration = await registerMcpOAuthClient(
          asMetadata,
          {
            clientName: p.clientName ?? 'GoodVibes',
            redirectUris: [validatedRedirectUri],
            ...(p.scope ? { scope: p.scope } : {}),
          },
          fetchOpts,
        );
      }
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const auth = buildMcpOAuthPkceAuthorization({
        asMetadata,
        clientId: registration.clientId,
        redirectUri: validatedRedirectUri,
        resourceUrl: prm.resource,
        ...(p.scope ? { callerScope: p.scope } : {}),
        ...(prm.scopes_supported ? { prmScopes: prm.scopes_supported } : {}),
      });
      // Prune expired flows (>10 min) and bound map size
      const now = Date.now();
      for (const [st, entry] of [...pendingMcpOAuthFlows.entries()]) {
        if (now - entry.createdAt > 10 * 60_000) pendingMcpOAuthFlows.delete(st);
      }
      while (pendingMcpOAuthFlows.size >= 64) {
        const oldest = pendingMcpOAuthFlows.keys().next().value;
        if (oldest === undefined) break;
        pendingMcpOAuthFlows.delete(oldest);
      }
      const flowRecord: PendingMcpOAuthFlow = {
        serverId: p.id,
        serverUrl: prm.resource,
        redirectUri: validatedRedirectUri,
        codeVerifier: auth.codeVerifier,
        asMetadata,
        registration,
        createdAt: now,
      };
      mcpOAuthFlowMeta.set(flowRecord, {
        existedAtStart,
        expectedServerUrl,
        ...(p.allowHttp ? { allowHttp: true } : {}),
        ...(approvedPrivateHosts ? { approvedPrivateHosts } : {}),
      });
      pendingMcpOAuthFlows.set(auth.state, flowRecord);
      return {
        state: auth.state,
        authorizationUrl: auth.authorizationUrl,
        issuer: asMetadata.issuer,
        resource: auth.resource,
        clientId: registration.clientId,
      };
    },
  });

  ctx.registerRpc({
    method: 'mcp.oauthComplete',
    riskClass: 'admin',
    description: 'Complete OAuth 2.1 PKCE token exchange for a remote MCP server and store tokens in encrypted vault',
    inputSchema: z.object({
      state: z.string().min(1),
      code: z.string().min(1),
      iss: z.string().optional(),
      allowHttp: z.boolean().optional(),
      allowPrivateHost: z.boolean().optional(),
    }),
    handler: async (p) => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const initialPending = pendingMcpOAuthFlows.get(p.state);
      if (!initialPending || Date.now() - initialPending.createdAt > 10 * 60_000) {
        pendingMcpOAuthFlows.delete(p.state);
        throw new Error('Invalid or expired MCP OAuth state');
      }
      return runWithMcpServerLock(mcpServerLocks, initialPending.serverId, async () => {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        const pending = pendingMcpOAuthFlows.get(p.state);
        pendingMcpOAuthFlows.delete(p.state);
        if (!pending || pending !== initialPending || Date.now() - pending.createdAt > 10 * 60_000) {
          throw new Error('Invalid or expired MCP OAuth state');
        }
        const meta = mcpOAuthFlowMeta.get(pending);
        const assertServerStillMatches = (): void => {
          const liveEntry = mcpClients.get(pending.serverId);
          const persistedRow = sink.db
            .query<{ transport: string; url: string | null }, [string]>('SELECT transport, url FROM mcp_servers WHERE id = ?')
            .get(pending.serverId);
          if (meta?.existedAtStart && !liveEntry && !persistedRow) {
            throw new Error(`MCP server "${pending.serverId}" was removed before OAuth completed`);
          }
          if (liveEntry || persistedRow) {
            const currentTransport = liveEntry?.client.config.transport ?? persistedRow?.transport;
            if (currentTransport !== 'http' && currentTransport !== 'sse') {
              throw new Error(`MCP server "${pending.serverId}" was retargeted to non-HTTP transport before OAuth completed`);
            }
            const currentUrlRaw = liveEntry?.client.config.url ?? persistedRow?.url ?? undefined;
            const currentUrl = normalizeMcpUrlForComparison(currentUrlRaw);
            const expectedUrl = meta?.expectedServerUrl ?? normalizeMcpUrlForComparison(pending.serverUrl);
            const resourceUrl = normalizeMcpUrlForComparison(pending.serverUrl);
            if (currentUrl && currentUrl !== expectedUrl && currentUrl !== resourceUrl) {
              throw new Error(`MCP server "${pending.serverId}" was retargeted before OAuth completed`);
            }
            if (currentUrlRaw && !oauthTokenMatchesServerUrl(pending.serverUrl, currentUrlRaw)) {
              throw new Error(`MCP server "${pending.serverId}" URL does not match OAuth resource "${pending.serverUrl}"`);
            }
          }
        };
        assertServerStillMatches();
        const effectiveAllowHttp = Boolean(p.allowHttp || meta?.allowHttp);
        let effectiveApprovedPrivateHosts: ReadonlySet<string> | undefined = meta?.approvedPrivateHosts;
        if (!effectiveApprovedPrivateHosts && p.allowPrivateHost) {
          const parsedResource = new URL(pending.serverUrl);
          const resourceHost = parsedResource.hostname.toLowerCase();
          if (isCloudMetadataHost(resourceHost)) {
            throw new Error(`Refused cloud metadata OAuth URL "${pending.serverUrl}"`);
          }
          effectiveApprovedPrivateHosts = new Set<string>([resourceHost]);
        }
        const token = await exchangeMcpOAuthCode(
          {
            asMetadata: pending.asMetadata,
            registration: pending.registration,
            code: p.code,
            codeVerifier: pending.codeVerifier,
            redirectUri: pending.redirectUri,
            resourceUrl: pending.serverUrl,
            ...(p.iss !== undefined ? { callbackIss: p.iss } : {}),
          },
          {
            ...(effectiveAllowHttp ? { allowHttp: true } : {}),
            ...(effectiveApprovedPrivateHosts ? { approvedPrivateHosts: effectiveApprovedPrivateHosts } : {}),
          },
        );
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        assertServerStillMatches();
        const oauthSuffix = mcpOAuthSecretKey(pending.serverId).slice('GOODVIBES_MCP_OAUTH_'.length);
        const oauthKey = `GOODVIBES_MCP_OAUTH_${oauthSuffix}`;
        secrets.set(oauthKey, JSON.stringify(token), 'daemon-needed');
        daemon.execution?.onSecretChanged(oauthKey);
        return {
          ok: true,
          serverId: pending.serverId,
          issuer: token.issuer,
          resource: token.resource,
          ...(token.expiresAt !== undefined ? { expiresAt: token.expiresAt } : {}),
          hasRefreshToken: Boolean(token.refreshToken),
        };
      });
    },
  });

  const assertPluginSurfaceCaller = (action: string): ReturnType<typeof requestPrincipalStorage.getStore> => {
    const caller = requestPrincipalStorage.getStore();
    if (isPeerPrincipal(caller) || isSessionScopedPrincipal(caller) || (caller?.kind === 'user' && !isAdminPrincipal(caller))) {
      throw new Error(`Forbidden: peer-link and single-session principals cannot ${action}.`);
    }
    return caller;
  };

  ctx.registerRpc({
    method: 'plugins.status',
    riskClass: 'admin',
    description: 'Inspect sandboxed third-party plugin runtime statuses, trust tiers, active VM count, and all 10 bridged surfaces',
    inputSchema: z.object({ includeLogs: z.boolean().optional() }).optional(),
    handler: async (p) => ({
      allowThirdPartyPlugins,
      activeVmCount: pluginHost.activeVmCount,
      plugins: pluginHost.getStatus(),
      commands: pluginHost.listCommands(),
      surfaces: pluginHost.getSurfaces(),
      ...(p?.includeLogs ? { logs: pluginHost.getLogs(50) } : {}),
    }),
  });

  ctx.registerRpc({
    method: 'plugins.list',
    riskClass: 'admin',
    description: 'List installed sandboxed plugins and their registered tools, commands, hooks, and surfaces',
    inputSchema: z.object({}).optional(),
    handler: async () => ({
      allowThirdPartyPlugins,
      activeVmCount: pluginHost.activeVmCount,
      plugins: pluginHost.getStatus(),
      commands: pluginHost.listCommands(),
      surfaces: pluginHost.getSurfaces(),
    }),
  });

  ctx.registerRpc({
    method: 'plugins.listPanels',
    riskClass: 'read',
    exposure: 'ui',
    authPolicy: { access: 'scoped', requiredScopes: ['session:read'], peerAllowed: false, sessionScoped: 'forbidden', stepUp: 'never' },
    description: 'List sanitized read-only descriptors for sandboxed plugin-registered UI panels',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const caller = assertPluginSurfaceCaller('list plugin panels');
      const redactionCtx = isRestrictedDevicePrincipal(caller)
        ? getPrincipalRedactionContext(caller, buildDefaultExportRedactionContext({ profileValues: live.ownerProfileStore?.exportMaskValues() ?? [] }))
        : undefined;
      const rawPanels = pluginHost.getSurfaces().panels;
      const panels = await Promise.all(
        rawPanels.map(async (panel) => {
          const hasUiHtml = panel.hasUiHtml === true || await pluginHost.detectPanelHasUiHtml(panel.pluginId, panel.id);
          return {
            pluginId: panel.pluginId,
            panelId: panel.id,
            title: redactionCtx ? redactExportText(panel.title, redactionCtx) : panel.title,
            hasActions: panel.hasActions,
            ...(panel.slot !== undefined ? { slot: panel.slot } : {}),
            ...(panel.description !== undefined
              ? { description: redactionCtx ? redactExportText(panel.description, redactionCtx) : panel.description }
              : {}),
            ...(hasUiHtml ? { hasUiHtml: true } : {}),
          };
        }),
      );
      return { panels };
    },
  });

  ctx.registerRpc({
    method: 'plugins.reload',
    riskClass: 'admin',
    description: 'Atomically reload installed sandboxed plugins in fresh QuickJS-WASM sandboxes',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const plugins = await pluginHost.reload();
      emitPluginChangedEvent(daemon, 'reload');
      return { ok: true, allowThirdPartyPlugins, activeVmCount: pluginHost.activeVmCount, plugins, commands: pluginHost.listCommands(), surfaces: pluginHost.getSurfaces() };
    },
  });

  ctx.registerRpc({
    method: 'plugins.unload',
    riskClass: 'admin',
    description: 'Unload a sandboxed plugin (or all plugins), freeing QuickJS WASM VMs immediately and unregistering all bridged surfaces',
    inputSchema: z.object({ id: z.string().min(1).optional() }).optional(),
    handler: async (p) => {
      const res = await pluginHost.unload(p?.id);
      emitPluginChangedEvent(daemon, 'unload', p?.id);
      return { ok: true, unloaded: res.unloaded, activeVmCount: pluginHost.activeVmCount, plugins: res.statuses };
    },
  });

  registerPluginAdminRpcs(ctx, daemon);

  ctx.registerRpc({
    method: 'plugins.invokeCommand',
    riskClass: 'admin',
    description: 'Invoke a registered sandboxed plugin slash command directly through PluginRuntimeHost',
    inputSchema: z.object({ name: z.string().trim().min(1), args: z.string().optional(), sessionId: z.string().min(1).optional(), workspaceRoot: z.string().min(1).optional() }),
    handler: async (p) => {
      const invoked = await pluginHost.invokeCommand(p.name, p.args ?? '', {
        ...(p.sessionId ? { sessionId: p.sessionId } : {}),
        ...(p.workspaceRoot ? { workspaceRoot: validateWorkspacePath(p.workspaceRoot) } : {}),
      });
      return { ok: true, ...invoked };
    },
  });

  ctx.registerRpc({
    method: 'plugins.invokeGatewayMethod',
    riskClass: 'write',
    description: 'Execute a sandboxed plugin-registered gateway method handler',
    inputSchema: z.object({ method: z.string().trim().min(1), args: z.unknown().optional() }),
    handler: async (p) => {
      const rpcTransport = requestRpcTransportStorage.getStore() ?? 'internal';
      const caller = assertPluginSurfaceCaller('invoke plugin gateway methods');
      if (caller?.kind === 'device' && !caller.scopes.includes('admin') && !caller.scopes.includes('session:write') && !caller.scopes.includes('*')) {
        throw new Error('Forbidden: paired device lacks "session:write" scope required for plugin gateway methods.');
      }
      const accessLevel: 'public' | 'authenticated' | 'operator' | 'internal' =
        rpcTransport === 'internal' && !caller
          ? 'internal'
          : isAdminPrincipal(caller)
            ? 'operator'
            : caller
              ? 'authenticated'
              : 'public';
      const invoked = await pluginHost.invokeGatewayMethod(p.method, p.args, { transport: rpcTransport, accessLevel });
      return { ok: true, ...invoked };
    },
  });

  ctx.registerRpc({
    method: 'plugins.renderPanel',
    riskClass: 'read',
    description: 'Render a sandboxed plugin-registered UI panel',
    inputSchema: z.object({ panelId: z.string().trim().min(1), width: z.number().int().min(10).max(400).optional(), height: z.number().int().min(4).max(200).optional() }),
    handler: async (p) => {
      const caller = assertPluginSurfaceCaller('render plugin panels');
      return cleanRpcOutputForPrincipal(sanitizeRenderedPanelForRpc(await pluginHost.renderPanel(p.panelId, p.width ?? 80, p.height ?? 24)), caller);
    },
  });

  ctx.registerRpc({
    method: 'plugins.invokePanelAction',
    riskClass: 'write',
    description: 'Invoke an interactive action on a sandboxed plugin-registered UI panel',
    inputSchema: z.object({ panelId: z.string().trim().min(1), actionId: z.string().trim().min(1), payload: z.unknown().optional() }),
    handler: async (p) => {
      assertPluginSurfaceCaller('invoke plugin panel actions');
      const invoked = await pluginHost.invokePanelAction(p.panelId, p.actionId, p.payload);
      const raw = invoked.result;
      const msg = typeof raw === 'string'
        ? raw
        : (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as Record<string, unknown>)['message'] === 'string'
          ? ((raw as Record<string, unknown>)['message'] as string)
          : undefined);
      return { ok: true, ...invoked, ...(typeof msg === 'string' ? { message: msg } : {}) };
    },
  });

  ctx.registerRpc({
    method: 'plugins.sendChannelMessage',
    riskClass: 'admin',
    description: 'Send a message through a sandboxed plugin-registered channel',
    inputSchema: z.object({ channelId: z.string().trim().min(1), payload: z.record(z.string(), z.unknown()).optional(), content: z.string().optional(), target: z.string().optional() }),
    handler: async (p) => ({
      ok: true,
      ...(await pluginHost.sendChannelMessage(p.channelId, { ...(p.payload ?? {}), ...(p.content !== undefined ? { content: p.content } : {}), ...(p.target !== undefined ? { target: p.target } : {}) })),
    }),
  });

  ctx.registerRpc({
    method: 'plugins.respondPrompt',
    riskClass: 'admin',
    description: 'Respond to an active interactive plugin UI prompt (select, confirm, or input)',
    inputSchema: z.object({ promptId: z.string().trim().min(1), value: z.union([z.string(), z.boolean()]).optional(), cancelled: z.boolean().optional() }),
    handler: async (p) => {
      const resolved = pluginHost.respondPrompt(p.promptId, p.value, p.cancelled);
      return { ok: resolved, promptId: p.promptId, resolved };
    },
  });

  ctx.registerRpc({
    method: 'providers.discoverModels',
    riskClass: 'network',
    description: 'Query live /models endpoint for a provider and return available model IDs',
    inputSchema: z.object({ providerId: z.string().min(1) }),
    handler: async (p) => {
      const spec = BUILTIN_PROVIDERS.find((b) => b.id === p.providerId);
      if (spec?.apiKeyEnv) {
        await secrets.resolveRefAsync(spec.apiKeyEnv).catch(() => undefined);
      }
      if (spec?.altApiKeyEnv) {
        await secrets.resolveRefAsync(spec.altApiKeyEnv).catch(() => undefined);
      }
      await secrets.warmExternalRefsAsync(undefined, process.env).catch(() => {});
      const discovered = nativeDriver ? await nativeDriver.discoverProviderModels(p.providerId) : [];
      if (discovered.length > 0 || spec) {
        return {
          providerId: p.providerId,
          models: discovered,
        };
      }
      // Include declared models for plugin-registered providers instead of returning `[]`
      const pluginProv = pluginHost.listProviders().find(
        (prov) => prov.name.toLowerCase() === p.providerId.trim().toLowerCase(),
      );
      if (pluginProv) {
        const pluginModels = pluginProv.models
          .map((m) => {
            if (typeof m === 'string') return m.trim();
            if (m && typeof m === 'object' && !Array.isArray(m)) {
              const rec = m as Record<string, unknown>;
              if (typeof rec['id'] === 'string') return rec['id'].trim();
              if (typeof rec['name'] === 'string') return rec['name'].trim();
            }
            return '';
          })
          .filter((id) => id.length > 0);
        return {
          providerId: p.providerId,
          models: [...new Set(pluginModels)],
        };
      }
      return {
        providerId: p.providerId,
        models: [],
      };
    },
  });

  ctx.registerRpc({
    method: 'models.catalog',
    riskClass: 'read',
    description: 'Return unified model catalog merged from live provider discovery, models.dev cache, built-in defaults, and plugin providers/virtual models',
    inputSchema: z.object({
      providerId: z.string().min(1).optional(),
      includeUnconfigured: z.boolean().optional(),
    }).optional(),
    handler: async (p) => {
      const base = nativeDriver
        ? await nativeDriver.modelCatalog.getSnapshotAsync({
            ...(p?.providerId ? { providerId: p.providerId } : {}),
            ...(p?.includeUnconfigured !== undefined ? { includeUnconfigured: p.includeUnconfigured } : {}),
          })
        : {
            models: [],
            fetchedAt: null,
            stale: false,
            sources: { modelsDev: 0, liveProviders: 0, builtin: 0 },
            reports: [],
          };
      const existingIds = new Set(base.models.map((m) => m.id));
      const reservedCatalogPrefixes = new Set<string>([
        ...RESERVED_BUILTIN_PROVIDER_IDS,
        ...BUILTIN_PROVIDERS.map((bp) => bp.id.toLowerCase()),
        'multi',
      ]);
      const hasReservedBuiltinPrefix = (rawModelId: string): boolean => {
        const trimmedId = rawModelId.trim();
        const slashIdx = trimmedId.indexOf('/');
        if (slashIdx > 0 && reservedCatalogPrefixes.has(trimmedId.slice(0, slashIdx).toLowerCase())) {
          return true;
        }
        const colonIdx = trimmedId.indexOf(':');
        if (colonIdx > 0 && reservedCatalogPrefixes.has(trimmedId.slice(0, colonIdx).toLowerCase())) {
          return true;
        }
        return false;
      };
      const extraModels: Array<typeof base.models[number]> = [];
      for (const prov of pluginHost.listProviders()) {
        if (reservedCatalogPrefixes.has(prov.name.toLowerCase())) continue;
        if (p?.providerId && prov.name !== p.providerId) continue;
        for (const rawModel of prov.models) {
          const rawId = (typeof rawModel === 'string'
            ? rawModel
            : rawModel && typeof rawModel === 'object' && !Array.isArray(rawModel)
              ? (typeof (rawModel as Record<string, unknown>)['id'] === 'string'
                  ? ((rawModel as Record<string, unknown>)['id'] as string)
                  : typeof (rawModel as Record<string, unknown>)['name'] === 'string'
                    ? ((rawModel as Record<string, unknown>)['name'] as string)
                    : '')
              : '').trim();
          if (!rawId) continue;
          if (hasReservedBuiltinPrefix(rawId)) continue;
          const slashIdx = rawId.indexOf('/');
          const alreadyOwnedPrefix =
            slashIdx > 0 && rawId.slice(0, slashIdx).toLowerCase() === prov.name.toLowerCase();
          const qualifiedId = alreadyOwnedPrefix ? rawId : `${prov.name}/${rawId}`;
          if (existingIds.has(qualifiedId)) continue;
          existingIds.add(qualifiedId);
          extraModels.push({
            id: qualifiedId,
            rawId,
            bareModelName: rawId,
            provider: prov.name,
            displayName: `${rawId} (${prov.name})`,
            pricingTier: 'unknown',
            qualityTier: 'unknown',
            source: 'live',
            available: true,
          });
        }
      }
      for (const vm of pluginHost.listVirtualModels()) {
        if (hasReservedBuiltinPrefix(vm.id)) continue;
        if (vm.providerName && reservedCatalogPrefixes.has(vm.providerName.toLowerCase())) continue;
        const providerName = vm.providerName ?? `plugin:${vm.pluginId}`;
        if (p?.providerId && providerName !== p.providerId && vm.pluginId !== p.providerId) continue;
        if (existingIds.has(vm.id)) continue;
        existingIds.add(vm.id);
        extraModels.push({
          id: vm.id,
          rawId: vm.id,
          bareModelName: vm.id,
          provider: providerName,
          displayName: vm.displayName ?? vm.id,
          pricingTier: 'unknown',
          qualityTier: 'unknown',
          source: 'synthetic',
          available: true,
        });
      }
      const catalog = withProgramsModels(base, p?.providerId);
      return extraModels.length === 0 ? catalog : { ...catalog, models: [...catalog.models, ...extraModels] };
    },
  });

  ctx.registerRpc({
    method: 'models.refresh',
    riskClass: 'network',
    description: 'Refresh live models from models.dev, all configured providers, and local OpenAI-compatible runtimes',
    inputSchema: z.object({
      force: z.boolean().optional(),
      providerId: z.string().min(1).optional(),
      includeModelsDev: z.boolean().optional(),
    }).optional(),
    handler: async (p) => {
      if (!nativeDriver) {
        return {
          models: [],
          fetchedAt: null,
          stale: false,
          sources: { modelsDev: 0, liveProviders: 0, builtin: 0 },
          reports: [],
          refreshedProviders: 0,
          added: 0,
          removed: 0,
          modelsDevStatus: 'unavailable' as const,
        };
      }
      await secrets.warmExternalRefsAsync().catch(() => {});
      return withProgramsModels(await nativeDriver.modelCatalog.refresh({
        ...(p?.force !== undefined ? { force: p.force } : {}),
        ...(p?.providerId ? { providerId: p.providerId } : {}),
        ...(p?.includeModelsDev !== undefined ? { includeModelsDev: p.includeModelsDev } : {}),
      }), p?.providerId);
    },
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
      const caller = requestPrincipalStorage.getStore();
      const isRestrictedDevice =
        caller?.kind === 'guest'
        || (caller?.kind === 'user' && !isAdminPrincipal(caller))
        || (caller?.kind === 'device' && !caller.scopes.includes('admin') && !caller.scopes.includes('network'));
      if (Array.isArray(p?.extraEndpoints) && p.extraEndpoints.length > 0 && isRestrictedDevice) {
        throw new Error('Forbidden: providers.discoverLocal with extraEndpoints requires owner, admin, or network scope');
      }
      // Only include host-saved custom endpoints (`providers.localEndpoints` / `decision.baseUrl`)
      // and host environment overrides for owner/admin/network callers.
      const extraEndpoints: Array<{ readonly id?: string | undefined; readonly displayName?: string | undefined; readonly baseUrl: string }> = [
        ...(p?.extraEndpoints ?? []),
      ];
      if (!isRestrictedDevice) {
        const savedExtras = sink.getSetting<unknown>('providers.localEndpoints', []);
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
        if (live.currentDecisionTarget?.endpoint && endpointKind(live.currentDecisionTarget.endpoint) === 'local') {
          extraEndpoints.push({
            id: 'decision-target',
            displayName: 'Configured Local Decision Target',
            baseUrl: live.currentDecisionTarget.endpoint,
          });
        }
      }
      const discovered = await discoverLocalOpenAiRuntimes({
        timeoutMs: p?.timeoutMs,
        includeDefaults: p?.includeDefaults,
        extraEndpoints,
        ...(isRestrictedDevice ? { env: {} } : {}),
      });
      const secretValues = daemon.secretValuesProvider();
      const sanitizeDiscoveredUrl = (rawUrl: string): string => {
        try {
          const parsed = new URL(rawUrl);
          return redactLocalText(`${parsed.origin}${parsed.pathname}`, secretValues);
        } catch {
          return redactLocalText(rawUrl, secretValues);
        }
      };
      const sanitizedRuntimes = discovered.map((rt) => {
        const base = {
          id: rt.id,
          displayName: rt.displayName,
          reachable: rt.reachable,
          models: rt.models,
          ...(rt.custom !== undefined ? { custom: rt.custom } : {}),
        };
        if (isRestrictedDevice) {
          return base;
        }
        return {
          ...base,
          baseUrl: sanitizeDiscoveredUrl(rt.baseUrl),
        };
      });
      return {
        runtimes: redactValue(sanitizedRuntimes, 'local', { secretValues }),
      };
    },
  });

  ctx.registerRpc({
    method: 'auth.deviceFlow.start',
    riskClass: 'admin',
    description: 'Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub Copilot / GitHub Enterprise / OpenAI)',
    inputSchema: z.union([
      z.object({
        provider: z.enum(['github-copilot']),
        domain: z.string().min(1).optional(),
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
        return startCopilotDeviceAuthFn({ domain: p.domain });
      }
      return startDeviceCodeOAuth(p as { deviceAuthUrl: string; clientId: string; scope?: string });
    },
  });

  const providerFlowEpochs = new Map<string, number>();
  const flowEpochs = new WeakMap<ActiveSubscriptionFlow, number>();
  const bumpProviderFlowEpoch = (provider: string): number => {
    const next = (providerFlowEpochs.get(provider) ?? 0) + 1;
    providerFlowEpochs.set(provider, next);
    return next;
  };
  const isSubscriptionFlowStillCommitable = (
    flowId: string,
    rec: ActiveSubscriptionFlow,
    expectedEpoch: number,
  ): boolean => (
    rec.status === 'pending'
    && activeSubscriptionFlows.get(flowId) === rec
    && (providerFlowEpochs.get(rec.provider) ?? 0) === expectedEpoch
    && !live.daemonStopped
    && !daemonShutdownAbort.signal.aborted
    && !sink.isClosed()
  );
  const cancelActiveFlowsForProvider = async (
    provider: ActiveSubscriptionFlow['provider'],
    reason: string,
    deleteFromMap: boolean,
  ): Promise<void> => {
    const harnessToCancel: Array<{ readonly provider: ProgramSignIn; readonly harnessFlowId: string }> = [];
    for (const [oldId, oldRec] of [...activeSubscriptionFlows.entries()]) {
      if (oldRec.provider !== provider) continue;
      if (oldRec.status === 'pending') {
        oldRec.status = 'cancelled';
        oldRec.completedAt = Date.now();
        oldRec.message = reason;
      }
      cleanupSubscriptionFlow(oldId);
      if (
        oldRec.kind === 'harness'
        && oldRec.harnessFlowId
        && isProgramSignIn(oldRec.provider)
      ) {
        harnessToCancel.push({ provider: oldRec.provider, harnessFlowId: oldRec.harnessFlowId });
      }
      if (deleteFromMap) {
        activeSubscriptionFlows.delete(oldId);
      }
    }
    for (const h of harnessToCancel) {
      await harnessProviderService.cancelAuthLogin(h.provider, h.harnessFlowId).catch(() => {});
    }
  };

  ctx.registerRpc({
    method: 'auth.deviceFlow.poll',
    riskClass: 'admin',
    description: 'Poll an RFC 8628 OAuth 2.0 Device Authorization Grant and store the resulting provider token encrypted at rest',
    inputSchema: z.union([
      z.object({
        provider: z.enum(['github-copilot']),
        domain: z.string().min(1).optional(),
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
      if ('provider' in p) {
        const startEpoch = providerFlowEpochs.get('github-copilot') ?? 0;
        const res = await pollCopilotDeviceAuthFn({ domain: p.domain, deviceCode: p.deviceCode });
        if (res.status === 'authorized') {
          if (
            (providerFlowEpochs.get('github-copilot') ?? 0) !== startEpoch
            || live.daemonStopped
            || daemonShutdownAbort.signal.aborted
            || sink.isClosed()
          ) {
            return { status: 'error' as const, error: 'Sign-in flow was cancelled or superseded by sign-out.' };
          }
          const targetKey = 'GITHUB_COPILOT_TOKEN';
          const valueToStore = res.domain !== 'github.com'
            ? JSON.stringify({ token: res.accessToken, domain: res.domain })
            : res.accessToken;
          secrets.set(targetKey, valueToStore, 'daemon-needed');
          nativeDriver?.providerHealth.clearProvider('github-copilot');
          return { status: 'authorized' as const, storedKey: targetKey, domain: res.domain };
        }
        return res;
      }
      const allowedDeviceFlowSecretKeys = new Set<string>([
        'GITHUB_COPILOT_TOKEN',
        'COPILOT_GITHUB_TOKEN',
        'OPENAI_CODEX_ACCESS_TOKEN',
      ]);
      for (const bp of BUILTIN_PROVIDERS) {
        if (bp.apiKeyEnv) allowedDeviceFlowSecretKeys.add(bp.apiKeyEnv);
        if (bp.altApiKeyEnv) allowedDeviceFlowSecretKeys.add(bp.altApiKeyEnv);
      }
      if (nativeDriver) {
        for (const prov of await nativeDriver.listProvidersAsync()) {
          if (prov.apiKeyEnv) allowedDeviceFlowSecretKeys.add(prov.apiKeyEnv);
          if (prov.altApiKeyEnv) allowedDeviceFlowSecretKeys.add(prov.altApiKeyEnv);
        }
      }
      const targetKey = (p.secretKey ?? 'GITHUB_COPILOT_TOKEN').trim();
      if (!allowedDeviceFlowSecretKeys.has(targetKey)) {
        throw new Error(
          `Refused auth.deviceFlow.poll secretKey "${targetKey}": only configured provider credential keys are allowed`,
        );
      }
      const epochProvider =
        targetKey === 'GITHUB_COPILOT_TOKEN' || targetKey === 'COPILOT_GITHUB_TOKEN'
          ? 'github-copilot'
          : targetKey === 'OPENAI_CODEX_ACCESS_TOKEN'
            ? 'openai-codex'
            : undefined;
      const startEpoch = epochProvider ? (providerFlowEpochs.get(epochProvider) ?? 0) : undefined;
      const res = await pollDeviceCodeOAuthFn(p);
      if (res.status === 'authorized') {
        if (
          (epochProvider !== undefined && (providerFlowEpochs.get(epochProvider) ?? 0) !== startEpoch)
          || live.daemonStopped
          || daemonShutdownAbort.signal.aborted
          || sink.isClosed()
        ) {
          return { status: 'error' as const, error: 'Sign-in flow was cancelled or superseded by sign-out.' };
        }
        secrets.set(targetKey, res.accessToken, 'daemon-needed');
        nativeDriver?.providerHealth.clearAll();
        return { status: 'authorized' as const, storedKey: targetKey };
      }
      return res;
    },
  });

  const cancelHarnessSubscriptionFlow = (flow: ActiveSubscriptionFlow | undefined): void => {
    if (
      flow
      && flow.kind === 'harness'
      && flow.harnessFlowId
      && isProgramSignIn(flow.provider)
    ) {
      void harnessProviderService.cancelAuthLogin(flow.provider, flow.harnessFlowId).catch(() => {});
    }
  };

  const pruneSubscriptionFlows = (nowMs = Date.now(), reserveSlot = false): void => {
    for (const [id, flow] of activeSubscriptionFlows.entries()) {
      if (flow.status === 'pending' && nowMs > flow.expiresAt) {
        flow.status = 'expired';
        flow.completedAt = flow.completedAt ?? nowMs;
        flow.message = flow.message ?? 'Sign-in flow expired; restart to try again.';
        cleanupSubscriptionFlow(id);
        cancelHarnessSubscriptionFlow(flow);
      }
    }
    for (const [id, flow] of activeSubscriptionFlows.entries()) {
      if (flow.status !== 'pending') {
        const terminalAt = flow.completedAt ?? flow.expiresAt;
        if (nowMs - terminalAt >= TERMINAL_SUBSCRIPTION_FLOW_RETENTION_MS) {
          cleanupSubscriptionFlow(id);
          activeSubscriptionFlows.delete(id);
        }
      }
    }
    const maxAllowed = reserveSlot ? Math.max(0, MAX_SUBSCRIPTION_FLOWS - 1) : MAX_SUBSCRIPTION_FLOWS;
    while (activeSubscriptionFlows.size > maxAllowed) {
      let evictId: string | undefined;
      for (const [id, flow] of activeSubscriptionFlows.entries()) {
        if (flow.status !== 'pending') {
          evictId = id;
          break;
        }
      }
      if (!evictId) {
        evictId = activeSubscriptionFlows.keys().next().value;
      }
      if (!evictId) break;
      const evicted = activeSubscriptionFlows.get(evictId);
      const wasPending = Boolean(evicted && evicted.status === 'pending');
      if (evicted && wasPending) {
        evicted.status = 'expired';
        evicted.completedAt = nowMs;
      }
      cleanupSubscriptionFlow(evictId);
      if (wasPending) {
        cancelHarnessSubscriptionFlow(evicted);
      }
      activeSubscriptionFlows.delete(evictId);
    }
  };

  const attachSubscriptionFlowExpiryTimer = (
    flowId: string,
    rec: ActiveSubscriptionFlow,
    ttlMs: number,
  ): void => {
    const clampedTtl = Math.max(1_000, Math.min(30 * 60 * 1000, Math.floor(ttlMs)));
    rec.timeoutTimer = setTimeout(() => {
      const wasPending = rec.status === 'pending';
      if (wasPending) {
        rec.status = 'expired';
        rec.completedAt = Date.now();
        rec.message = 'Sign-in flow expired; restart to try again.';
      }
      cleanupSubscriptionFlow(flowId);
      if (wasPending) {
        cancelHarnessSubscriptionFlow(rec);
      }
      pruneSubscriptionFlows();
    }, clampedTtl);
    unrefTimer(rec.timeoutTimer);
  };

  ctx.registerRpc({
    method: 'auth.subscription.start',
    riskClass: 'admin',
    description: 'Start a subscription sign-in flow (OpenAI ChatGPT/Codex PKCE + local callback, GitHub Copilot device flow, or a Claude Code, Codex or Antigravity sign-in through the program itself)',
    inputSchema: z.object({
      provider: z.enum(['openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity']),
      domain: z.string().min(1).optional(),
      remote: z.boolean().optional(),
      /** One of the program's own sign-in methods. */
      method: z.string().min(1).optional(),
    }),
    handler: async (p) => {
      if (isProgramSignIn(p.provider)) {
        assertDriverAllowedByManagedPolicy(p.provider);
      }
      pruneSubscriptionFlows(Date.now(), true);
      const flowId = `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const flowEpoch = bumpProviderFlowEpoch(p.provider);
      await cancelActiveFlowsForProvider(p.provider, 'Superseded by a newer sign-in attempt.', false);
      if ((providerFlowEpochs.get(p.provider) ?? 0) !== flowEpoch || live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Sign-in start was superseded or cancelled');
      }
      if (p.provider === 'openai-codex') {
        const pkce = createOpenAiCodexPkceFlow();
        const rec: ActiveSubscriptionFlow & {
          readonly provider: 'openai-codex';
          readonly kind: 'pkce';
          authorizationUrl: string;
          redirectUri: string;
          localCallbackListening: boolean;
          readonly state: string;
          readonly codeVerifier: string;
        } = {
          flowId,
          provider: 'openai-codex',
          kind: 'pkce',
          status: 'pending',
          authorizationUrl: pkce.authorizationUrl,
          redirectUri: pkce.redirectUri,
          localCallbackListening: false,
          expiresAt: pkce.expiresAt,
          state: pkce.state,
          codeVerifier: pkce.codeVerifier,
        };
        flowEpochs.set(rec, flowEpoch);
        // Bind dual-stack loopback listeners (127.0.0.1:1455 + [::1]:1455) so `http://localhost:1455/auth/callback`
        // works in every browser regardless of IPv4 vs IPv6 localhost resolution (falls back to paste if port busy).
        if (!p.remote) {
          let handlingCallback = false;
          const handleOAuthCallback = async (req: Request): Promise<Response> => {
            const url = new URL(req.url);
            if (url.pathname === '/favicon.ico') {
              return new Response(null, { status: 204, headers: { connection: 'close' } });
            }
            if (url.pathname !== '/auth/callback') {
              return new Response('Not found', { status: 404, headers: { connection: 'close' } });
            }
            if (rec.status === 'authorized') {
              return new Response(
                '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Signed in to GoodVibes</h2><p>OpenAI ChatGPT / Codex subscription connected. You can close this browser tab.</p></body></html>',
                { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            }
            // Validate `state` BEFORE mutating flow state or shutting down the listener so bogus
            // or unauthenticated loopback requests can NEVER abort an active OAuth sign-in flow.
            const presentedState = url.searchParams.get('state')?.trim() ?? '';
            if (!presentedState || !constantTimeEqualUtf8(presentedState, rec.state)) {
              return new Response(
                '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#f88"><h2>Invalid sign-in state</h2><p>Missing or mismatched OAuth state parameter.</p></body></html>',
                { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            }
            if (!isSubscriptionFlowStillCommitable(flowId, rec, flowEpoch) || Date.now() > rec.expiresAt) {
              if (rec.status === 'pending' && Date.now() > rec.expiresAt) {
                rec.status = 'expired';
                rec.completedAt = Date.now();
                rec.message = 'Sign-in flow expired; restart to try again.';
                cleanupSubscriptionFlow(flowId, { graceful: true });
              }
              return new Response(
                '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#f88"><h2>Sign-in flow inactive</h2><p>This sign-in attempt is no longer active. Please restart sign-in from GoodVibes.</p></body></html>',
                { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            }
            if (handlingCallback || rec.completing) {
              return new Response(
                '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Completing sign-in…</h2><p>GoodVibes is finishing your OpenAI ChatGPT / Codex sign-in. You can return to GoodVibes.</p></body></html>',
                { status: 202, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            }
            handlingCallback = true;
            rec.completing = true;
            try {
              const parsed = parseOpenAiCodexCallbackInput(url.toString(), rec.state);
              const bundle = await exchangeOpenAiCodexAuthCodeFn({
                code: parsed.code,
                codeVerifier: rec.codeVerifier,
                redirectUri: rec.redirectUri,
              });
              // Re-verify post-await so cancelled, superseded, expired, or post-logout flows NEVER persist tokens.
              if (!isSubscriptionFlowStillCommitable(flowId, rec, flowEpoch)) {
                cleanupSubscriptionFlow(flowId, { graceful: true });
                return new Response(
                  '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#f88"><h2>Sign-in cancelled</h2><p>This sign-in flow was cancelled, superseded, or signed out before completion.</p></body></html>',
                  { status: 409, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
                );
              }
              secrets.set('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken, 'daemon-needed');
              if (bundle.refreshToken) {
                secrets.set('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken, 'daemon-needed');
              } else {
                secrets.delete('OPENAI_CODEX_REFRESH_TOKEN');
              }
              nativeDriver?.providerHealth.clearProvider('openai-codex');
              rec.status = 'authorized';
              rec.completedAt = Date.now();
              rec.message = 'Signed in to OpenAI ChatGPT / Codex subscription.';
              void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'openai-codex' }).catch(() => {});
              cleanupSubscriptionFlow(flowId, { graceful: true });
              return new Response(
                '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Signed in to GoodVibes</h2><p>OpenAI ChatGPT / Codex subscription connected. You can close this browser tab.</p></body></html>',
                { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            } catch (err) {
              const rawMsg = err instanceof Error ? err.message : String(err);
              const safeMsg = redactLocalText(rawMsg, daemon.secretValuesProvider());
              if (isSubscriptionFlowStillCommitable(flowId, rec, flowEpoch)) {
                rec.status = 'error';
                rec.completedAt = Date.now();
                rec.message = safeMsg;
              }
              cleanupSubscriptionFlow(flowId, { graceful: true });
              return new Response(
                `<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#f88"><h2>Sign-in failed</h2><p>${escapeHtml(safeMsg)}</p></body></html>`,
                { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
              );
            } finally {
              handlingCallback = false;
              rec.completing = false;
            }
          };
          const bound = bindDualStackLoopbackCallbackServer(1455, handleOAuthCallback);
          if (bound.servers.length > 0) {
            rec.callbackServers = bound.servers;
            rec.localCallbackListening = true;
          } else {
            rec.localCallbackListening = false;
          }
        }
        attachSubscriptionFlowExpiryTimer(flowId, rec, Math.max(1_000, pkce.expiresAt - Date.now()));
        activeSubscriptionFlows.set(flowId, rec);
        return {
          flowId,
          provider: rec.provider,
          kind: rec.kind,
          status: rec.status,
          authorizationUrl: rec.authorizationUrl,
          redirectUri: rec.redirectUri,
          localCallbackListening: rec.localCallbackListening,
          expiresInSec: 600,
        };
      }

      if (p.provider === 'github-copilot') {
        const flow = await startCopilotDeviceAuthFn({ domain: p.domain });
        if (
          (providerFlowEpochs.get('github-copilot') ?? 0) !== flowEpoch
          || live.daemonStopped
          || daemonShutdownAbort.signal.aborted
          || sink.isClosed()
        ) {
          throw new Error('GitHub Copilot sign-in start was cancelled or superseded');
        }
        const ttlMs = flow.expiresInSec * 1000;
        const rec: ActiveSubscriptionFlow = {
          flowId,
          provider: 'github-copilot',
          kind: 'device-code',
          status: 'pending',
          verificationUri: flow.verificationUri,
          userCode: flow.userCode,
          deviceCode: flow.deviceCode,
          domain: p.domain,
          expiresAt: Date.now() + ttlMs,
        };
        flowEpochs.set(rec, flowEpoch);
        attachSubscriptionFlowExpiryTimer(flowId, rec, ttlMs);
        activeSubscriptionFlows.set(flowId, rec);
        return {
          flowId,
          provider: 'github-copilot' as const,
          kind: 'device-code' as const,
          status: 'pending' as const,
          verificationUri: flow.verificationUri,
          userCode: flow.userCode,
          intervalSec: flow.intervalSec,
          expiresInSec: flow.expiresInSec,
        };
      }

      const started = await harnessProviderService.startAuthLogin(p.provider, {
        remote: p.remote,
        method: p.method,
      });
      if (
        (providerFlowEpochs.get(p.provider) ?? 0) !== flowEpoch
        || live.daemonStopped
        || daemonShutdownAbort.signal.aborted
        || sink.isClosed()
      ) {
        if (started.flowId) {
          await harnessProviderService.cancelAuthLogin(p.provider, started.flowId).catch(() => {});
        }
        throw new Error(`${p.provider} sign-in start was cancelled or superseded`);
      }
      const harnessStatus = started.status === 'succeeded' ? 'authorized' : started.status === 'failed' ? 'error' : 'pending';
      const harnessTtlMs = 10 * 60 * 1000;
      const safeStartedError = started.error
        ? redactLocalText(started.error, daemon.secretValuesProvider())
        : undefined;
      const harnessRec: ActiveSubscriptionFlow = {
        flowId,
        provider: p.provider,
        kind: 'harness',
        status: harnessStatus,
        ...(harnessStatus !== 'pending' ? { completedAt: Date.now() } : {}),
        authorizationUrl: started.authUrl,
        acceptsCode: started.acceptsCode,
        message: safeStartedError,
        harnessFlowId: started.flowId,
        expiresAt: Date.now() + harnessTtlMs,
      };
      flowEpochs.set(harnessRec, flowEpoch);
      if (harnessStatus === 'pending') {
        attachSubscriptionFlowExpiryTimer(flowId, harnessRec, harnessTtlMs);
      }
      activeSubscriptionFlows.set(flowId, harnessRec);
      return {
        flowId,
        provider: p.provider,
        kind: 'harness' as const,
        status: harnessStatus,
        authorizationUrl: started.authUrl,
        acceptsCode: started.acceptsCode,
        message: safeStartedError,
        // The programs' sign-ins end by themselves after five minutes.
        expiresInSec: 300,
      };
    },
  });

  ctx.registerRpc({
    method: 'auth.subscription.status',
    riskClass: 'admin',
    description: 'Poll or read the live state of an active subscription OAuth sign-in flow',
    inputSchema: z.object({ flowId: z.string().min(1) }),
    handler: async (p) => {
      pruneSubscriptionFlows();
      const rec = activeSubscriptionFlows.get(p.flowId);
      if (!rec) {
        return { flowId: p.flowId, status: 'expired' as const, message: 'Sign-in flow not found or expired.' };
      }
      if (rec.status === 'pending' && Date.now() > rec.expiresAt) {
        rec.status = 'expired';
        rec.completedAt = Date.now();
        rec.message = 'Sign-in flow expired.';
        cleanupSubscriptionFlow(p.flowId);
        cancelHarnessSubscriptionFlow(rec);
      }
      if (rec.status === 'pending' && rec.kind === 'device-code' && rec.deviceCode && !rec.completing) {
        const expectedEpoch = flowEpochs.get(rec) ?? (providerFlowEpochs.get(rec.provider) ?? 0);
        rec.completing = true;
        try {
          const polled = await pollCopilotDeviceAuthFn({ domain: rec.domain, deviceCode: rec.deviceCode }).catch((err) => ({
            status: 'error' as const,
            error: err instanceof Error ? err.message : String(err),
          }));
          // Re-verify post-await so cancelled, superseded, expired, or post-logout flows NEVER persist tokens.
          if (isSubscriptionFlowStillCommitable(p.flowId, rec, expectedEpoch)) {
            if (polled.status === 'authorized') {
              const targetKey = 'GITHUB_COPILOT_TOKEN';
              const valueToStore = polled.domain !== 'github.com'
                ? JSON.stringify({ token: polled.accessToken, domain: polled.domain })
                : polled.accessToken;
              secrets.set(targetKey, valueToStore, 'daemon-needed');
              nativeDriver?.providerHealth.clearProvider('github-copilot');
              rec.status = 'authorized';
              rec.completedAt = Date.now();
              rec.message = 'Signed in to GitHub Copilot.';
              cleanupSubscriptionFlow(p.flowId);
              void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'github-copilot' }).catch(() => {});
            } else if (polled.status === 'error') {
              rec.status = 'error';
              rec.completedAt = Date.now();
              rec.message = polled.error
                ? redactLocalText(polled.error, daemon.secretValuesProvider())
                : 'GitHub Copilot sign-in failed.';
              cleanupSubscriptionFlow(p.flowId);
            }
          }
        } finally {
          rec.completing = false;
        }
      } else if (rec.status === 'pending' && rec.kind === 'harness' && rec.harnessFlowId && isProgramSignIn(rec.provider)) {
        const snap = harnessProviderService.getAuthFlow(rec.provider, rec.harnessFlowId);
        if (snap) {
          if (snap.authUrl) rec.authorizationUrl = snap.authUrl;
          rec.acceptsCode = snap.acceptsCode;
          rec.message = snap.message;
          if (snap.status === 'succeeded') {
            rec.status = 'authorized';
            rec.completedAt = Date.now();
            rec.message = `Signed in to ${rec.provider}.`;
            cleanupSubscriptionFlow(p.flowId);
          } else if (snap.status === 'failed') {
            rec.status = 'error';
            rec.completedAt = Date.now();
            rec.message = snap.error
              ? redactLocalText(snap.error, daemon.secretValuesProvider())
              : 'Sign-in failed.';
            cleanupSubscriptionFlow(p.flowId);
          } else if (snap.status === 'cancelled') {
            rec.status = 'cancelled';
            rec.completedAt = Date.now();
            rec.message = 'Sign-in cancelled.';
            cleanupSubscriptionFlow(p.flowId);
          }
        }
      }
      return {
        flowId: rec.flowId,
        provider: rec.provider,
        kind: rec.kind,
        status: rec.status,
        ...(rec.message ? { message: rec.message } : {}),
        ...(rec.authorizationUrl ? { authorizationUrl: rec.authorizationUrl } : {}),
        ...(rec.acceptsCode !== undefined ? { acceptsCode: rec.acceptsCode } : {}),
        ...(rec.verificationUri ? { verificationUri: rec.verificationUri } : {}),
        ...(rec.userCode ? { userCode: rec.userCode } : {}),
        ...(rec.localCallbackListening !== undefined ? { localCallbackListening: rec.localCallbackListening } : {}),
      };
    },
  });

  ctx.registerRpc({
    method: 'auth.subscription.complete',
    riskClass: 'admin',
    description: 'Complete a subscription OAuth flow by submitting a pasted callback URL or authorization code',
    inputSchema: z.object({
      flowId: z.string().min(1),
      codeOrUrl: z.string().min(1),
    }),
    handler: async (p) => {
      pruneSubscriptionFlows();
      const rec = activeSubscriptionFlows.get(p.flowId);
      if (!rec) throw new Error('Sign-in flow not found or expired');
      if (Date.now() > rec.expiresAt) {
        if (rec.status === 'pending') {
          rec.status = 'expired';
          rec.completedAt = Date.now();
          rec.message = 'Sign-in flow expired; restart to try again.';
          cleanupSubscriptionFlow(p.flowId);
          cancelHarnessSubscriptionFlow(rec);
        }
        throw new Error('Sign-in flow has expired; restart to try again');
      }
      if (rec.status !== 'pending') {
        throw new Error(`Sign-in flow "${p.flowId}" is no longer pending (status: ${rec.status})`);
      }
      if (rec.completing) {
        throw new Error(`Sign-in flow "${p.flowId}" is already being completed`);
      }
      const expectedEpoch = flowEpochs.get(rec) ?? (providerFlowEpochs.get(rec.provider) ?? 0);
      rec.completing = true;
      try {
        if (rec.kind === 'pkce' && rec.provider === 'openai-codex' && rec.state && rec.codeVerifier) {
          const parsed = parseOpenAiCodexCallbackInput(p.codeOrUrl, rec.state);
          const bundle = await exchangeOpenAiCodexAuthCodeFn({
            code: parsed.code,
            codeVerifier: rec.codeVerifier,
            redirectUri: rec.redirectUri,
          });
          // Re-verify post-await so cancelled, superseded, expired, or post-logout flows NEVER persist tokens.
          if (!isSubscriptionFlowStillCommitable(p.flowId, rec, expectedEpoch)) {
            cleanupSubscriptionFlow(p.flowId);
            throw new Error(`Sign-in flow "${p.flowId}" was cancelled, superseded, or signed out before completion`);
          }
          secrets.set('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken, 'daemon-needed');
          if (bundle.refreshToken) {
            secrets.set('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken, 'daemon-needed');
          } else {
            secrets.delete('OPENAI_CODEX_REFRESH_TOKEN');
          }
          nativeDriver?.providerHealth.clearProvider('openai-codex');
          rec.status = 'authorized';
          rec.completedAt = Date.now();
          rec.message = 'Signed in to OpenAI ChatGPT / Codex subscription.';
          cleanupSubscriptionFlow(p.flowId);
          void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'openai-codex' }).catch(() => {});
          return { status: 'authorized' as const, provider: rec.provider, message: rec.message };
        }
        if (rec.kind === 'harness' && rec.harnessFlowId && isProgramSignIn(rec.provider)) {
          assertDriverAllowedByManagedPolicy(rec.provider);
          const res = await harnessProviderService.submitAuthCode(rec.provider, rec.harnessFlowId, p.codeOrUrl.trim());
          if (!isSubscriptionFlowStillCommitable(p.flowId, rec, expectedEpoch)) {
            cleanupSubscriptionFlow(p.flowId);
            throw new Error(`Sign-in flow "${p.flowId}" was cancelled, superseded, or signed out before completion`);
          }
          rec.status = res.status === 'succeeded' ? 'authorized' : res.status === 'failed' ? 'error' : 'pending';
          if (rec.status !== 'pending') {
            rec.completedAt = Date.now();
            cleanupSubscriptionFlow(p.flowId);
          }
          rec.message = res.error
            ? redactLocalText(res.error, daemon.secretValuesProvider())
            : (rec.status === 'authorized' ? `Signed in to ${rec.provider}.` : undefined);
          return { status: rec.status, provider: rec.provider, ...(rec.message ? { message: rec.message } : {}) };
        }
        throw new Error(`Flow "${p.flowId}" does not accept manual code completion`);
      } finally {
        rec.completing = false;
      }
    },
  });

  ctx.registerRpc({
    method: 'auth.subscription.cancel',
    riskClass: 'admin',
    description: 'Cancel an active subscription OAuth sign-in flow and close any callback listener',
    inputSchema: z.object({ flowId: z.string().min(1) }),
    handler: async (p) => {
      const rec = activeSubscriptionFlows.get(p.flowId);
      if (!rec) return { cancelled: false };
      rec.status = 'cancelled';
      rec.completedAt = Date.now();
      rec.message = 'Sign-in cancelled.';
      cleanupSubscriptionFlow(p.flowId);
      activeSubscriptionFlows.delete(p.flowId);
      if (rec.kind === 'harness' && rec.harnessFlowId && isProgramSignIn(rec.provider)) {
        await harnessProviderService.cancelAuthLogin(rec.provider, rec.harnessFlowId).catch(() => {});
      }
      return { cancelled: true };
    },
  });

  ctx.registerRpc({
    method: 'auth.subscription.logout',
    riskClass: 'admin',
    description: 'Sign out of a subscription provider and remove stored encrypted tokens',
    inputSchema: z.object({
      provider: z.enum(['openai-codex', 'github-copilot', 'claude-code', 'codex', 'antigravity']),
    }),
    handler: async (p) => {
      bumpProviderFlowEpoch(p.provider);
      await cancelActiveFlowsForProvider(p.provider, 'Cancelled by sign-out.', true);
      if (p.provider === 'openai-codex') {
        secrets.delete('OPENAI_CODEX_ACCESS_TOKEN');
        secrets.delete('OPENAI_CODEX_REFRESH_TOKEN');
        nativeDriver?.providerHealth.clearProvider('openai-codex');
        return { loggedOut: true, provider: p.provider };
      }
      if (p.provider === 'github-copilot') {
        secrets.delete('GITHUB_COPILOT_TOKEN');
        nativeDriver?.providerHealth.clearProvider('github-copilot');
        return { loggedOut: true, provider: p.provider };
      }
      const result = await harnessProviderService.logoutAuth(p.provider);
      if (!result.ok) throw new Error(result.detail ?? `Could not sign out of ${p.provider}.`);
      return { loggedOut: true, provider: p.provider };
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
      return { drivers: sanitizeDriverStatusesForPrincipal(statuses, requestPrincipalStorage.getStore()) };
    },
  });

  ctx.registerRpc({
    method: 'drivers.setDefault',
    riskClass: 'admin',
    description: 'Set the default driver for unmapped providers (recommended: native)',
    inputSchema: z.object({ driverId: DriverIdSchema }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      const next = engine.setDefaultDriver(p.driverId);
      notifySettingChanged('drivers.default', next);
      syncClusterSetting('drivers.default', next);
      return { defaultDriver: next };
    },
  });

  ctx.registerRpc({
    method: 'drivers.setProvider',
    riskClass: 'admin',
    description: 'Map a provider family (anthropic, openai, google, meta) to a concurrent CLI harness',
    inputSchema: z.object({ provider: z.string().min(1), driverId: DriverIdSchema }),
    handler: async (p) => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      const canonical = assertProviderDriverCompatible(p.provider, p.driverId);
      const next = engine.setProviderDriver(canonical, p.driverId);
      notifySettingChanged('drivers.providers', next);
      syncClusterSetting('drivers.providers', next);
      return { providerDrivers: next };
    },
  });

  ctx.registerRpc({
    method: 'providers.health',
    riskClass: 'read',
    description: 'Inspect live provider health holds (rate limits, auth errors, transient outages)',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const rawHealth = nativeDriver?.providerHealth.readHealth() ?? {};
      const safeHealth = redactValue(rawHealth, 'local', { secretValues: daemon.secretValuesProvider() });
      return { health: safeHealth };
    },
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
}
