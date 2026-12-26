import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import {
  arrangeModels,
  DriverIdSchema,
  effortSettingKey,
  isSignInOver,
  joinCommandLine,
  mcpServerSignInLine,
  type DriverId,
  type McpServerKey,
  type McpServerVariable,
  type ModuleContext,
  type PageOfServer,
  type ProgramModels,
  type ProgramSignIn,
  unrefTimer,
} from '@goodvibes/contracts';
import { assertProviderDriverCompatible, orAborted, type AgentDriver } from '@goodvibes/driver-core';
import {
  BUILTIN_PROVIDERS,
  createOpenAiCodexPkceFlow,
  exchangeOpenAiCodexAuthCode,
  parseOpenAiCodexCallbackInput,
  pollCopilotDeviceAuth,
  pollDeviceCodeOAuth,
  ProviderHttpError,
  startCopilotDeviceAuth,
  startDeviceCodeOAuth,
  SUBSCRIPTION_PROVIDERS,
  type ModelCatalogRecord,
} from '@goodvibes/driver-native';
import { endpointKind } from '@goodvibes/judgment';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertWithinWorkspace, discoverLocalOpenAiRuntimes, ensurePrivateSafeTmpCwd, sessionFolder } from '@goodvibes/sandbox';
import {
  canonicalizeMcpPinEndpoint,
  canonicalToolSchemaHash,
  McpHttpClient,
  mcpOAuthSecretKey,
  McpStdioPluginClient,
  readRegularFileNoFollow,
  RESERVED_BUILTIN_PROVIDER_IDS,
  resolveMcpPinEndpoint,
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
import type { ActiveSubscriptionFlow, DaemonContext, McpConnectConfig, McpServerConnectionState } from './daemon-context.ts';
import { savedMcpFolder } from './daemon-migrations.ts';
import { shownKey, shownNames, shownVariables } from './mcp-keys.ts';
import {
  endPendingMcpSignIns,
  findUntrustedMcpSecretRef,
  parseSaved,
  resolveMcpRecordSecretRefs,
  runWithMcpServerLock,
  sameStringRecord,
  storedMcpSignIn,
  valueContainsMcpSecretRef,
} from './mcp-manager.ts';
import { pagesOf } from './mcp-pages.ts';
import { mcpSignInKey, registerMcpSignInRpcs } from './mcp-sign-ins.ts';
import { askingDevice } from './rpc-program-sign-ins.ts';
import {
  emitPluginChangedEvent,
  registerPluginAdminRpcs,
  sanitizeRenderedPanelForRpc,
} from './rpc-plugin-admin.ts';
import { registerRunningHooksRpcs } from './running-hooks.ts';
import { projectFolderFor } from './work-project.ts';

const MAX_SUBSCRIPTION_FLOWS = 64;
const TERMINAL_SUBSCRIPTION_FLOW_RETENTION_MS = 5 * 60 * 1000;
const SIGN_IN_TOO_LATE = 'The sign-in took too long. Start it again.';
const SIGN_IN_GONE = 'This sign-in is no longer open. Start it again.';

/** With `false` the answer has what is there now. `plugin.changed` says when a plugin has come up that was still being loaded. */
const WAIT_FOR_PLUGINS = z.boolean().optional();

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

function savedCommand(json: string | null): string[] | undefined {
  try {
    const parsed = JSON.parse(json ?? 'null') as unknown;
    return Array.isArray(parsed) ? parsed.filter((part): part is string => typeof part === 'string') : undefined;
  } catch {
    return undefined;
  }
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
    programAccounts,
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
    inputSchema: z.object({ waitForPlugins: WAIT_FOR_PLUGINS }).optional(),
    handler: async (p) => {
      if (p?.waitForPlugins !== false) await pluginHost.whenLoaded(['register.provider']);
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
        ].map((p) => (p.configured ? { ...p, hold: nativeDriver?.keyHold(p.id) } : p)),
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
        targets.map((d) => harnessProviderService.getUsage(d.id, { forceRefresh: p?.forceRefresh })),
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
      /** The last list, at once and without asking the program. */
      saved: z.boolean().optional(),
      forceRefresh: z.boolean().optional(),
      /** Also the models the user hid. */
      hidden: z.boolean().optional(),
    }),
    handler: async (p): Promise<ProgramModels> => {
      assertDriverAllowedByManagedPolicy(p.driverId);
      const { acpAgentId, forceRefresh } = p;
      const found = p.saved
        ? harnessProviderService.savedModels(p.driverId, { acpAgentId })
        : await harnessProviderService.getModels(p.driverId, { acpAgentId, forceRefresh });
      const list = { ...found, models: [...arrangeModels(found.models, programAccounts.models(p), p.hidden)] };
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
          const list = harnessProviderService.savedModels(driverId);
          if (list.stale) void harnessProviderService.getModels(driverId).catch(() => {});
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

  /** With the models that plugins add. */
  const withPluginsModels = <T extends { readonly models: readonly ModelCatalogRecord[] }>(catalog: T, onlyProvider?: string): T => {
    const existingIds = new Set(catalog.models.map((m) => m.id));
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
    const extraModels: ModelCatalogRecord[] = [];
    for (const prov of pluginHost.listProviders()) {
      if (reservedCatalogPrefixes.has(prov.name.toLowerCase())) continue;
      if (onlyProvider && prov.name !== onlyProvider) continue;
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
      if (onlyProvider && providerName !== onlyProvider && vm.pluginId !== onlyProvider) continue;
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
    return extraModels.length === 0 ? catalog : { ...catalog, models: [...catalog.models, ...extraModels] };
  };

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
      const device = askingDevice();
      /** What the user gave a server, as it is saved, or as it runs when it isn't. */
      const given = (id: string, kind: 'headers' | 'env', running: Readonly<Record<string, string | undefined>> | undefined): Record<string, string> => {
        return parseSaved(secrets.get(`mcp.${id}.${kind}`)) ?? (running ?? {}) as Record<string, string>;
      };
      /** How a server stands with its sign-in: missing or there, and the one that runs now or has failed. */
      const signInOf = (id: string, state: McpServerConnectionState | undefined) => {
        const needsSignIn = state?.needsSignIn === true;
        const signIn = harnessProviderService.signIns.of(mcpSignInKey(id), device);
        const isNews = signIn && (!isSignInOver(signIn) || (signIn.state === 'failed' && (needsSignIn || state?.status !== 'connected')));
        return {
          ...(needsSignIn ? { needsSignIn } : secrets.has(mcpOAuthSecretKey(id)) ? { signedIn: true } : {}),
          ...(state?.needsKey ? { needsKey: state.needsKey } : {}),
          ...(isNews ? { signIn } : {}),
        };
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
        readonly needsSignIn?: boolean | undefined;
        readonly needsKey?: 'missing' | 'refused' | undefined;
        readonly signedIn?: boolean | undefined;
        readonly signIn?: ProgramSignIn | undefined;
        /** The key of an address; absent when it has none. */
        readonly key?: McpServerKey | undefined;
        /** The variables of a program. */
        readonly variables?: readonly McpServerVariable[] | undefined;
        /** It connects anew when its running calls have ended, for a change or because the user wants that. */
        readonly afterCalls?: 'change' | 'reconnect' | undefined;
        /** It is being started, or tried with changed settings while it is connected. */
        readonly isStarting?: true | undefined;
        readonly toolCount: number;
        readonly tools: readonly string[];
        /** The pages its tools have; absent when it has none. */
        readonly pages?: readonly PageOfServer[] | undefined;
        readonly digest: string;
      }> = [];

      const saved = new Map(sink.db
        .query<{
          id: string;
          transport: string;
          command_json: string | null;
          url: string | null;
          expected_digest: string | null;
          project: string;
          key_header: string | null;
          shown_variables_json: string | null;
        }, []>('SELECT id, transport, command_json, url, expected_digest, project, key_header, shown_variables_json FROM mcp_servers')
        .all()
        .map((row) => [row.id, row]));
      for (const id of new Set([...mcpClients.keys(), ...saved.keys()])) {
        const entry = mcpClients.get(id);
        const row = saved.get(id);
        const connState = daemon.mcpServerStates?.get(id);
        entry?.client.checkIsAlive(30_000);
        // The running connection may still have the settings from before a change.
        const url = row ? row.url : entry?.client.config.url;
        const command = row ? savedCommand(row.command_json) : entry?.client.config.command;
        const project = row ? row.project : entry?.project;
        const transport = row ? row.transport : entry?.client.config.transport ?? (url ? 'http' : 'stdio');
        const key = url ? shownKey(given(id, 'headers', entry?.client.config.headers), row?.key_header ?? undefined) : undefined;
        const env = url ? {} : given(id, 'env', entry?.client.config.env);
        const pages = pagesOf(entry?.client.getDiscoveredToolInfos() ?? []);
        servers.push({
          id,
          transport: transport === 'http' || transport === 'sse' ? transport : 'stdio',
          target: formatRedactedTarget(url, command),
          ...(project ? { project } : {}),
          status: entry ? connState?.status ?? 'connected' : connState?.status === 'reconnecting' ? 'reconnecting' : 'offline',
          ...(connState?.lastError !== undefined ? { lastError: connState.lastError } : {}),
          ...(connState?.lastAttemptAt !== undefined ? { lastAttemptAt: connState.lastAttemptAt } : {}),
          ...(connState?.nextRetryAt !== undefined ? { nextRetryAt: connState.nextRetryAt } : {}),
          ...(connState?.changedTools ? { changedTools: connState.changedTools } : {}),
          ...(connState?.afterCalls ? { afterCalls: connState.afterCalls } : {}),
          ...(connState?.isStarting ? { isStarting: true } : {}),
          ...(url ? signInOf(id, connState) : {}),
          ...(key ? { key } : {}),
          ...(Object.keys(env).length > 0 ? { variables: shownVariables(env, shownNames(row?.shown_variables_json, env)) } : {}),
          attemptCount: connState?.attemptCount ?? 0,
          toolCount: entry?.toolNames.length ?? 0,
          tools: entry?.toolNames ?? [],
          ...(pages.length > 0 ? { pages } : {}),
          digest: (entry ? entry.client.getToolsDigest() : row?.expected_digest) ?? '',
        });
      }

      return { servers };
    },
  });

  const removeMcpServer = (id: string, isRenamed = false): Promise<{ readonly removed: boolean }> => runWithMcpServerLock(mcpServerLocks, id, async () => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('Daemon shutting down');
    }
    // Before the calls that wait for it go on: they find it gone, and none begins at a connection that ends now.
    const entry = mcpClients.get(id);
    mcpClients.delete(id);
    for (const name of entry?.toolNames ?? []) tools.unregister(name);
    daemon.cancelMcpReconnect?.(id);
    daemon.mcpServerStates?.delete(id);
    endPendingMcpSignIns(pendingMcpOAuthFlows, id, 'The server was removed.');
    await harnessProviderService?.signIns.drop(mcpSignInKey(id));
    const dbDeleted = sink.db.query('DELETE FROM mcp_servers WHERE id = ?').run(id).changes > 0;
    const headersDeleted = secrets.delete(`mcp.${id}.headers`);
    const envDeleted = secrets.delete(`mcp.${id}.env`);
    const oauthDeleted = secrets.delete(mcpOAuthSecretKey(id));
    const secretsDeleted = headersDeleted || envDeleted || oauthDeleted;
    if (!entry) return { removed: dbDeleted || secretsDeleted };
    // A removed server goes at once, also from a program whose turn is left running.
    daemon.execution?.mcpGateway.revokeByServer(id);
    await daemon.evictExternalDriverSessionsForMcpChange();
    // Calls that run under the old name of a server come to their end.
    if (isRenamed) await daemon.stopMcpClient(entry.client);
    else await entry.client.stop().catch(() => {});
    return { removed: true };
  });

  const waitForStartSchema = z.boolean().optional()
    .describe('false: answer as soon as a server that does not run yet is saved, with isStarting. mcp.servers.list tells what comes of it');
  const reasonIn = (err: unknown): string => (err instanceof Error ? err.message : String(err));

  ctx.registerRpc({
    method: 'mcp.servers.add',
    riskClass: 'admin',
    description: 'Save an out-of-process stdio or HTTP MCP server, start it, and register its tools',
    inputSchema: z.object({
      id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
      transport: z.enum(['stdio', 'http', 'sse']).optional(),
      command: z.array(z.string().min(1)).optional(),
      url: z.string().url().optional(),
      headers: z.record(z.string(), z.string()).optional(),
      env: z.record(z.string(), z.string()).optional(),
      key: z.object({
        value: z.string().describe('The key, or a reference to one, such as op://…'),
        header: z.string().optional().describe('The header it is sent in; without one it is sent as "Authorization: Bearer …"'),
      }).nullable().optional().describe('Key for an address; null removes it. The other headers stay'),
      variables: z.record(z.string(), z.object({
        value: z.string(),
        isShown: z.boolean().optional().describe('Not a secret: its value is shown again'),
      }).nullable()).optional().describe('Environment variables of a local program to set, or to remove with null. The others stay'),
      cwd: z.string().optional(),
      useBubblewrap: z.boolean().optional(),
      boundary: z.enum(['host-allowed', 'required']).optional(),
      isolateNetwork: z.boolean().optional(),
      expectedToolsDigest: z.string().optional(),
      project: z.string().optional().describe('Folder of the only project that gets its tools; empty for every project'),
      replace: z.boolean().optional().describe('Change the saved server; what is not named stays as it is'),
      renames: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional()
        .describe('The saved server that gets this name, with its sign-in and everything else that is not named'),
      waitForStart: waitForStartSchema,
    }),
    handler: async ({ waitForStart, ...p }, call) => {
      const stop = call?.signal;
      const oldId = p.renames === p.id ? undefined : p.renames;
      const saved = await daemon.connectAndPersistMcpServer({
        ...p,
        renames: oldId,
        ...(p.project ? { project: projectFolderFor(sink, validateWorkspacePath(p.project)) } : {}),
        keepsTheRest: true,
        savesBeforeSignIn: true,
        stop,
      });
      if (oldId) await removeMcpServer(oldId, true);
      if (!saved.isStarting || waitForStart === false) return saved;
      return { ...await daemon.whenMcpServerIsUp(p.id, stop), ...(saved.notKept ? { notKept: saved.notKept } : {}) };
    },
  });

  type ProjectServer = Pick<McpConnectConfig, 'command' | 'url' | 'headers' | 'env'>;

  /**
   * The name for a server of this project's .mcp.json, and whether it takes the place of what was saved from there and
   * never ran; nothing when it is there already.
   */
  const placeForProjectServer = (id: string, project: string, root: string, spec: ProjectServer): { readonly name: string; readonly replace: boolean } | undefined => {
    const folder = basename(project).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 24) || 'project';
    for (let count = 0; ; count += 1) {
      const ending = count === 0 ? '' : `-${folder}${count === 1 ? '' : `-${count}`}`;
      const name = `${id.slice(0, 64 - ending.length)}${ending}`;
      const saved = sink.db
        .query<{ command_json: string | null; url: string | null; cwd: string; expected_digest: string | null; project: string }, [string]>(
          'SELECT command_json, url, cwd, expected_digest, project FROM mcp_servers WHERE id = ?',
        )
        .get(name);
      const connected = mcpClients.get(name);
      if (!saved && !connected) return { name, replace: false };
      const owner = connected ? connected.project : saved?.project;
      if (owner && owner !== project) continue;
      if (connected) return undefined;
      const isAsSaved = saved?.command_json === (spec.command ? JSON.stringify(spec.command) : null)
        && saved.url === (spec.url ?? null)
        && (!spec.env || sameStringRecord(parseSaved(secrets.get(`mcp.${name}.env`)), spec.env))
        && (!spec.headers || sameStringRecord(parseSaved(secrets.get(`mcp.${name}.headers`)), spec.headers));
      if (isAsSaved && daemon.mcpServerStates.get(name)?.isStarting) return undefined;
      return { name, replace: saved?.project === project && saved.cwd === root && saved.expected_digest === null };
    }
  };

  ctx.registerRpc({
    method: 'mcp.servers.importProjectConfig',
    riskClass: 'admin',
    description: 'Save and start the MCP servers declared in a workspace .mcp.json file',
    inputSchema: z.object({ workspaceRoot: z.string().min(1), waitForStart: waitForStartSchema }),
    handler: async (p, call) => {
      const stop = call?.signal;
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
        const command = spec.command ? [spec.command, ...(spec.args ?? [])] : undefined;
        const { url, headers, env } = spec;
        try {
          const place = placeForProjectServer(id, project, safeRoot, { command, url, headers, env });
          if (!place) continue;
          const { name, replace } = place;
          await daemon.connectAndPersistMcpServer({
            id: name,
            transport: url ? 'http' : 'stdio',
            command,
            url,
            headers,
            env,
            cwd: safeRoot,
            project,
            useBubblewrap: true,
            replace,
          });
          imported.push(name);
          if (name !== id) warnings.push(`${id}: saved as ${name}, because another project has a server called ${id}`);
        } catch (err) {
          warnings.push(`${id}: ${reasonIn(err)}`);
        }
      }
      if (p.waitForStart === false) return { imported, warnings };
      const notes = await Promise.all(imported.map(async (name) => {
        const line = await daemon.whenMcpServerIsUp(name, stop).then(mcpServerSignInLine, reasonIn);
        return line === undefined ? [] : [`${name}: ${line}`];
      }));
      return { imported, warnings: [...warnings, ...notes.flat()] };
    },
  });

  ctx.registerRpc({
    method: 'mcp.servers.reconnect',
    riskClass: 'admin',
    description: 'Reconnect a persisted or offline out-of-process MCP server on demand',
    inputSchema: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), waitForStart: waitForStartSchema }),
    handler: async (p, call) => daemon.reconnectMcpServer(p.id, 'reconnect', { waitsForStart: p.waitForStart, stop: call?.signal }),
  });

  ctx.registerRpc({
    method: 'mcp.servers.remove',
    riskClass: 'admin',
    description: 'Disconnect an MCP server, remove persisted config & secrets, and unregister its tools',
    inputSchema: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/) }),
    handler: async (p) => removeMcpServer(p.id),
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
    handler: async (p, call) => runWithMcpServerLock(mcpServerLocks, p.id, async (isWanted) => {
      const stop = call?.signal;
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      // While a change waits for running calls, the saved settings are the ones that count.
      const liveClient = daemon.mcpServerStates?.get(p.id)?.afterCalls === 'change' ? undefined : mcpClients.get(p.id);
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
          const storedSignIn = storedMcpSignIn(secrets, () => mcpOAuthSecretKey(p.id));
          const savedOAuthToken = storedSignIn.load() ?? liveClient?.client.config.oauthToken;
          const requireOsContainment = policy.requiresOsContainment();
          const effectiveCwd = savedFolder ?? ensurePrivateSafeTmpCwd('goodvibes-mcp');
          const effectiveBoundary: 'host-allowed' | 'required' | undefined =
            requireOsContainment ? 'required' : (liveClient?.client.config.boundary ?? persistedBoundary);
          const effectiveUseBubblewrap = requireOsContainment
            ? true
            : (liveClient?.client.config.useBubblewrap ?? (persisted ? persisted.use_bubblewrap !== 0 : true));
          const effectiveIsolateNetwork =
            liveClient?.client.config.isolateNetwork ?? (persisted?.isolate_network === 1);
          const probeClient = transport === 'http' || transport === 'sse'
            ? new McpHttpClient({
                id: p.id,
                transport,
                url,
                headers: resolvedHeaders,
                cwd: effectiveCwd,
                ...(savedOAuthToken ? { oauthToken: savedOAuthToken } : {}),
                onOAuthTokenRefreshed: storedSignIn.keepRenewed,
                onUnauthorized: liveClient?.client.config.onUnauthorized,
                oauthOptions: {
                  allowHttp: true,
                  ...(daemon.dbPath !== ':memory:' ? { lockDir: join(daemon.dataDir, 'locks') } : {}),
                  loadLatestToken: storedSignIn.load,
                },
              })
            : new McpStdioPluginClient({
                id: p.id,
                transport: 'stdio',
                command,
                env: resolvedEnv,
                cwd: effectiveCwd,
                sessionFolder: sessionFolder('no-session', daemon.dataDir),
                useBubblewrap: effectiveUseBubblewrap,
                boundary: effectiveBoundary,
                isolateNetwork: effectiveIsolateNetwork,
              });
          const end = AbortSignal.any([daemonShutdownAbort.signal, isWanted, ...(stop ? [stop] : [])]);
          try {
            await orAborted(probeClient.start(), end);
            if (!p.endpoint) {
              resolvedEndpoint = canonicalizeMcpPinEndpoint(probeClient.getPinEndpoint());
            }
            toolsToPin = [...(await orAborted(probeClient.listRawTools(), end))];
          } finally {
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
              waitsUnderLock: true,
              stop,
            }
          : null;

        if (nextReconnectCfg) {
          try {
            const reconnected = await daemon.connectAndPersistMcpServer(nextReconnectCfg);
            return {
              ok: true,
              ...pin,
              reconnected: !reconnected.afterCalls,
              toolNames: reconnected.toolNames,
              ...(reconnected.afterCalls ? { afterCalls: true } : {}),
            };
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

  registerMcpSignInRpcs(ctx, daemon);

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
    method: 'plugins.logs',
    riskClass: 'admin',
    description: 'Read the last lines one plugin wrote to its log, with what the service noted about it',
    inputSchema: z.object({ id: z.string().trim().min(1) }),
    handler: async ({ id }) => pluginHost.logOf(id),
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
      return {
        panels: pluginHost.getSurfaces().panels.map((panel) => ({
          pluginId: panel.pluginId,
          panelId: panel.id,
          title: redactionCtx ? redactExportText(panel.title, redactionCtx) : panel.title,
          hasActions: panel.hasActions,
          ...(panel.slot !== undefined ? { slot: panel.slot } : {}),
          ...(panel.description !== undefined
            ? { description: redactionCtx ? redactExportText(panel.description, redactionCtx) : panel.description }
            : {}),
        })),
      };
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
  registerRunningHooksRpcs(ctx, daemon.runningHooks);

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
      await pluginHost.whenLoaded(['register.provider']);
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
      waitForPlugins: WAIT_FOR_PLUGINS,
    }).optional(),
    handler: async (p) => {
      if (p?.waitForPlugins !== false) await pluginHost.whenLoaded(['register.provider']);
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
      return withPluginsModels(withProgramsModels(base, p?.providerId), p?.providerId);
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
      const refreshed = await nativeDriver.modelCatalog.refresh({
        ...(p?.force !== undefined ? { force: p.force } : {}),
        ...(p?.providerId ? { providerId: p.providerId } : {}),
        ...(p?.includeModelsDev !== undefined ? { includeModelsDev: p.includeModelsDev } : {}),
      });
      return withPluginsModels(withProgramsModels(refreshed, p?.providerId), p?.providerId);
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
  const cancelActiveFlowsForProvider = (
    provider: ActiveSubscriptionFlow['provider'],
    reason: string,
    deleteFromMap: boolean,
  ): void => {
    for (const [oldId, oldRec] of [...activeSubscriptionFlows.entries()]) {
      if (oldRec.provider !== provider) continue;
      if (oldRec.status === 'pending') {
        oldRec.status = 'cancelled';
        oldRec.completedAt = Date.now();
        oldRec.message = reason;
      }
      cleanupSubscriptionFlow(oldId);
      if (deleteFromMap) {
        activeSubscriptionFlows.delete(oldId);
      }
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

  const pruneSubscriptionFlows = (nowMs = Date.now(), reserveSlot = false): void => {
    for (const [id, flow] of activeSubscriptionFlows.entries()) {
      if (flow.status === 'pending' && nowMs > flow.expiresAt) {
        flow.status = 'expired';
        flow.completedAt = flow.completedAt ?? nowMs;
        flow.message = flow.message ?? SIGN_IN_TOO_LATE;
        cleanupSubscriptionFlow(id);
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
      if (evicted?.status === 'pending') {
        evicted.status = 'expired';
        evicted.completedAt = nowMs;
      }
      cleanupSubscriptionFlow(evictId);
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
      if (rec.status === 'pending') {
        rec.status = 'expired';
        rec.completedAt = Date.now();
        rec.message = SIGN_IN_TOO_LATE;
      }
      cleanupSubscriptionFlow(flowId);
      pruneSubscriptionFlows();
    }, clampedTtl);
    unrefTimer(rec.timeoutTimer);
  };

  ctx.registerRpc({
    method: 'auth.subscription.start',
    riskClass: 'admin',
    description: 'Start a subscription sign-in flow (OpenAI ChatGPT/Codex PKCE + local callback or GitHub Copilot device flow)',
    inputSchema: z.object({
      provider: z.enum(['openai-codex', 'github-copilot']),
      domain: z.string().min(1).optional(),
      remote: z.boolean().optional(),
    }),
    handler: async (p) => {
      pruneSubscriptionFlows(Date.now(), true);
      const flowId = `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const flowEpoch = bumpProviderFlowEpoch(p.provider);
      cancelActiveFlowsForProvider(p.provider, 'Superseded by a newer sign-in attempt.', false);
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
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
                rec.message = SIGN_IN_TOO_LATE;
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
        askEverySec: flow.intervalSec,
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
        return { flowId: p.flowId, status: 'expired' as const, message: SIGN_IN_GONE };
      }
      if (rec.status === 'pending' && Date.now() > rec.expiresAt) {
        rec.status = 'expired';
        rec.completedAt = Date.now();
        rec.message = SIGN_IN_TOO_LATE;
        cleanupSubscriptionFlow(p.flowId);
      }
      if (rec.status === 'pending' && rec.kind === 'device-code' && rec.deviceCode && !rec.completing && Date.now() >= (rec.askAgainAt ?? 0)) {
        const expectedEpoch = flowEpochs.get(rec) ?? (providerFlowEpochs.get(rec.provider) ?? 0);
        rec.completing = true;
        try {
          const polled = await pollCopilotDeviceAuthFn({ domain: rec.domain, deviceCode: rec.deviceCode }).catch((err: unknown) => (
            // GitHub that can't be reached for a moment has not refused anything.
            err instanceof ProviderHttpError && err.statusCode < 500 && err.statusCode !== 429
              ? { status: 'error' as const, error: err.message }
              : { status: 'pending' as const }
          ));
          if (polled.status === 'slow_down') {
            rec.askEverySec = (rec.askEverySec ?? 5) + (polled.extraIntervalSec ?? 5);
            rec.askAgainAt = Date.now() + rec.askEverySec * 1000;
          }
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
      }
      return {
        flowId: rec.flowId,
        provider: rec.provider,
        kind: rec.kind,
        status: rec.status,
        ...(rec.message ? { message: rec.message } : {}),
        ...(rec.authorizationUrl ? { authorizationUrl: rec.authorizationUrl } : {}),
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
      if (!rec) throw new Error(SIGN_IN_GONE);
      // The browser may have come back to this computer before the address was pasted.
      if (rec.status === 'authorized') {
        return { status: 'authorized' as const, provider: rec.provider, message: rec.message };
      }
      if (Date.now() > rec.expiresAt) {
        if (rec.status === 'pending') {
          rec.status = 'expired';
          rec.completedAt = Date.now();
          rec.message = SIGN_IN_TOO_LATE;
          cleanupSubscriptionFlow(p.flowId);
        }
        throw new Error(SIGN_IN_TOO_LATE);
      }
      if (rec.status !== 'pending') {
        throw new Error(rec.message ?? SIGN_IN_GONE);
      }
      if (rec.completing) {
        return { status: 'pending' as const, provider: rec.provider, message: 'The sign-in is being finished.' };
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
      // What is signed in already is not undone by this. Signing out is another button.
      if (rec.status === 'authorized') return { cancelled: false, status: rec.status, message: rec.message };
      rec.status = 'cancelled';
      rec.completedAt = Date.now();
      rec.message = 'Sign-in cancelled.';
      cleanupSubscriptionFlow(p.flowId);
      activeSubscriptionFlows.delete(p.flowId);
      return { cancelled: true };
    },
  });

  ctx.registerRpc({
    method: 'auth.subscription.logout',
    riskClass: 'admin',
    description: 'Sign out of a subscription provider and remove stored encrypted tokens',
    inputSchema: z.object({
      provider: z.enum(['openai-codex', 'github-copilot']),
    }),
    handler: async (p) => {
      bumpProviderFlowEpoch(p.provider);
      cancelActiveFlowsForProvider(p.provider, 'Cancelled by sign-out.', true);
      const names = p.provider === 'openai-codex'
        ? ['OPENAI_CODEX_ACCESS_TOKEN', 'OPENAI_CODEX_REFRESH_TOKEN']
        : ['GITHUB_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN'];
      for (const name of names) secrets.delete(name);
      nativeDriver?.providerHealth.clearProvider(p.provider);
      const inEnvironment = names.find((name) => process.env[name]?.trim());
      return { loggedOut: inEnvironment === undefined, provider: p.provider, ...(inEnvironment ? { inEnvironment } : {}) };
    },
  });

  ctx.registerRpc({
    method: 'drivers.status',
    riskClass: 'read',
    description: 'Probe status of all registered AgentDrivers',
    inputSchema: z.object({
      /** Ask the programs that do not show by themselves whether they are signed in. */
      refresh: z.boolean().optional(),
    }).optional(),
    handler: async (p) => {
      if (p?.refresh) {
        await Promise.all(drivers.list().map(({ id }) => harnessProviderService.refreshStatus(id, {})));
      }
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
