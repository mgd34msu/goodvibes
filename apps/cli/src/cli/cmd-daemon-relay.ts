import { GoodVibesClient, isRefused, nameOfProgram, type ClientAccess, type GoodVibesClientOptions } from '@goodvibes/client-runtime';
import { connectOrFail } from '@goodvibes/client-runtime/hosts';
import type {
  AutonomyLevel,
  PermissionMode,
  ReasoningEffort,
  ShellSnapshot,
} from '@goodvibes/contracts';
import type { RunningDaemon, ServiceStart } from '@goodvibes/daemon';
import { emitUsageError, type ParsedCliArgs } from '../cli-args.ts';
import {
  bootstrapDaemonConnection,
  handleDaemonOrWebCommand,
  handleRelayCommand,
  isDisallowedSshDriverSetting,
  readLiveDiscovery,
  runningService,
} from '../cli-daemon-bootstrap.ts';
import { createSwitchableGoodVibesClient } from '../cli-hosts.ts';
import { beginTheEnd, CommandClient } from '../command-client.ts';
import { removePassingFolder } from '../passing-services.ts';
import { stripAllAnsi } from '../tui/ansi-sanitize.ts';
import type { CliRunOptions } from './cmd-mcp.ts';

export interface TransientSessionOverridesRestore {
  readonly sessionId: string;
  readonly previous: {
    readonly permissionMode?: PermissionMode | undefined;
    readonly autonomyLevel?: AutonomyLevel | undefined;
    readonly reasoningEffort?: ReasoningEffort | undefined;
    readonly systemPrompt?: string | undefined;
  } | null;
}

export interface DaemonSessionLifecycleState {
  embeddedDaemon: RunningDaemon | null;
  ephemeralStandaloneDir: string | null;
  client: GoodVibesClient | null;
  bootstrapHostWsUrl: string | null;
  bootstrapHostToken: string | undefined;
  /** Address and key of the service as it runs now. Unset when it runs inside this process. */
  renewAccess: (() => Promise<ClientAccess | null>) | undefined;
  /** Another connection to a host the window was on, which has more than an address and a key. */
  connectAgain?: (() => GoodVibesClient) | undefined;
  isStillOnBootstrapHost: () => boolean;
  overrideSessionToRestore: TransientSessionOverridesRestore | null;
  readonly priorConfigToRestore: Map<string, { readonly exists: boolean; readonly value: unknown }>;
  readonly transientRuleIds: string[];
}

export function createDaemonSessionLifecycleState(): DaemonSessionLifecycleState {
  return {
    embeddedDaemon: null,
    ephemeralStandaloneDir: null,
    client: null,
    bootstrapHostWsUrl: null,
    bootstrapHostToken: undefined,
    renewAccess: undefined,
    isStillOnBootstrapHost: () => true,
    overrideSessionToRestore: null,
    priorConfigToRestore: new Map(),
    transientRuleIds: [],
  };
}

/**
 * Handle `daemon`/`web`, `relay`, fail-closed `--ssh` driver/module checks, and stateful
 * live-daemon requirements (`auth login/poll`, `mcp oauth`, `pair`/`remote`).
 * Returns an exit code when handled/rejected, or `null` to proceed to daemon bootstrap.
 */
export async function handleDaemonRelayAndGuards(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly cwd: string;
  readonly dataDir: string;
  /** What `daemon` and `web` have begun before this was loaded. */
  readonly start: ServiceStart | undefined;
  readonly out: (s: string) => void;
  readonly errOut: (s: string) => void;
}): Promise<number | null> {
  const { parsed, options, cwd, dataDir, start, out, errOut } = input;

  if (parsed.command === 'daemon' || parsed.command === 'web') {
    // `goodvibes daemon stop` would start one otherwise.
    if (parsed.subArgs[0]) {
      return emitUsageError(
        `"goodvibes ${parsed.command}" takes no further word (got "${parsed.subArgs[0]}"). For the installed service use "goodvibes service status|start|stop|restart".`,
        parsed.output,
        out,
        errOut,
      );
    }
    return handleDaemonOrWebCommand({
      parsed,
      cwd,
      dataDir,
      start,
      standaloneDaemonOptions: options.standaloneDaemonOptions,
      out,
    });
  }

  if (parsed.command === 'relay') {
    return handleRelayCommand({
      parsed,
      out,
      errOut,
      ...(options.standaloneDaemonOptions?.managedPolicy !== undefined
        ? { managedPolicy: options.standaloneDaemonOptions.managedPolicy }
        : {}),
      ...(options.standaloneDaemonOptions?.managedPolicyPath !== undefined
        ? { managedPolicyPath: options.standaloneDaemonOptions.managedPolicyPath }
        : {}),
    });
  }

  // Fail-closed `--ssh` driver enforcement: remote SSH tool overrides only wrap NativeAgentDriver.
  if (parsed.sshTarget) {
    if (parsed.driver && parsed.driver !== 'native') {
      return emitUsageError(
        `--ssh works only with GoodVibes' own agent. ${nameOfProgram(parsed.driver)} would work on this computer.`,
        parsed.output,
        out,
        errOut,
      );
    }
    const invalidDriverConfig = (parsed.configOverrides ?? []).find(
      (ov) => isDisallowedSshDriverSetting(ov.key, ov.value),
    );
    if (invalidDriverConfig) {
      return emitUsageError(
        `--ssh works only with GoodVibes' own agent. Leave out -c "${invalidDriverConfig.key}": another program would work on this computer.`,
        parsed.output,
        out,
        errOut,
      );
    }
    const invalidModulesConfig = (parsed.configOverrides ?? []).find(
      (ov) => ov.key.toLowerCase() === 'modules.enabled' || ov.key.toLowerCase().startsWith('modules.'),
    );
    if (invalidModulesConfig) {
      return emitUsageError(
        `Modules run on this computer, so none can be switched on with --ssh. Leave out -c "${invalidModulesConfig.key}".`,
        parsed.output,
        out,
        errOut,
      );
    }
  }

  // Stateful multi-step OAuth & pairing commands require a running persistent daemon so in-memory
  // device/PKCE flows and HTTP callback/pairing endpoints stay alive after this CLI command exits.
  const requiresLiveDaemonReason = (() => {
    if (parsed.command === 'auth' && (parsed.subArgs[0] === 'login' || parsed.subArgs[0] === 'poll')) {
      return 'GoodVibes has to run while you sign in.';
    }
    if (parsed.command === 'mcp' && parsed.subArgs[0] === 'oauth') {
      return 'GoodVibes has to run while you sign in.';
    }
    if (
      parsed.command === 'pair'
      || (parsed.command === 'remote' && (parsed.subArgs[0] === undefined || parsed.subArgs[0] === 'pair'))
    ) {
      return 'GoodVibes has to run for another device to connect.';
    }
    return null;
  })();
  if (requiresLiveDaemonReason && !parsed.standalone && !options.standaloneDaemonOptions) {
    if (!await runningService(dataDir)) {
      const msg = `${requiresLiveDaemonReason} Start it first: goodvibes serve, or goodvibes service start when the service is installed.`;
      if (parsed.output === 'json' || parsed.output === 'stream-json') {
        out(`${JSON.stringify({ schemaVersion: 1, ok: false, stopReason: 'error', error: msg })}\n`);
      } else {
        errOut(`Error: ${stripAllAnsi(msg)}\n`);
      }
      return 1;
    }
  }

  return null;
}

export async function connectCliDaemonSession(input: {
  readonly parsed: ParsedCliArgs;
  readonly options: CliRunOptions;
  readonly dataDir: string;
  readonly lifecycle: DaemonSessionLifecycleState;
  readonly errOut: (text: string) => void;
}): Promise<{
  readonly wsUrl: string;
  readonly token: string | undefined;
  readonly switchableClient: ReturnType<typeof createSwitchableGoodVibesClient>;
  readonly activeClient: GoodVibesClient;
  readonly snapshot: ShellSnapshot;
}> {
  const { parsed, options, dataDir, lifecycle } = input;
  const conn = await bootstrapDaemonConnection({
    standalone: parsed.standalone,
    sshTarget: parsed.sshTarget,
    dataDir,
    standaloneDaemonOptions: options.standaloneDaemonOptions,
  });
  const wsUrl = conn.wsUrl;
  const token = conn.token;
  lifecycle.bootstrapHostWsUrl = wsUrl;
  lifecycle.bootstrapHostToken = token;
  lifecycle.embeddedDaemon = conn.embeddedDaemon;
  lifecycle.ephemeralStandaloneDir = conn.ephemeralStandaloneDir;

  const isLongLivedClient =
    parsed.command === 'tui'
    || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume')
    || Boolean(parsed.watch);
  const derivedHttpBaseUrl = (() => {
    try {
      const u = new URL(wsUrl);
      if (u.protocol === 'ws:') u.protocol = 'http:';
      else if (u.protocol === 'wss:') u.protocol = 'https:';
      else return undefined;
      const cleanPath = u.pathname.replace(/\/+$/, '').replace(/\/ws$/i, '');
      return `${u.origin}${cleanPath}`.replace(/\/+$/, '');
    } catch {
      return undefined;
    }
  })();
  // Every start of the service has its own key: a window reads it again when it has lost the connection.
  if (!conn.embeddedDaemon) {
    lifecycle.renewAccess = async () => {
      const live = await readLiveDiscovery(options.standaloneDaemonOptions?.dataDir ?? dataDir);
      return live ? { wsUrl: live.wsUrl, token: live.token } : null;
    };
  }
  const clientOptions: GoodVibesClientOptions = {
    wsUrl,
    ...(derivedHttpBaseUrl ? { httpBaseUrl: derivedHttpBaseUrl } : {}),
    token,
    ...(lifecycle.renewAccess ? { renewAccess: lifecycle.renewAccess } : {}),
    // An editor keeps its `goodvibes acp` for as long as it runs
    reconnect: isLongLivedClient || parsed.command === 'acp',
    compact: true,
    // `goodvibes run` hands on what comes in, with all of it
    ...(isLongLivedClient ? { showsFiles: false } : {}),
  };
  const switchableClient = createSwitchableGoodVibesClient(
    isLongLivedClient ? new GoodVibesClient(clientOptions) : new CommandClient(clientOptions, input.errOut),
  );
  const activeClient = switchableClient.client;
  lifecycle.client = activeClient;
  await activeClient.connect();
  const snapshot = await activeClient.call<ShellSnapshot>('shell.snapshot', {});

  return { wsUrl, token, switchableClient, activeClient, snapshot };
}

/** Takes back the rules, settings and levels that held for this run only, and says what could not be taken back. */
export async function undoSettingsOfRun(lifecycle: DaemonSessionLifecycleState, client: GoodVibesClient): Promise<readonly string[]> {
  const { transientRuleIds, priorConfigToRestore, overrideSessionToRestore } = lifecycle;
  const failures: string[] = [];
  for (const ruleId of transientRuleIds.splice(0)) {
    await client.call('permissions.rules.revoke', { id: ruleId }).catch(() => {
      failures.push(`the rule ${ruleId}`);
    });
  }
  const configEntries = [...priorConfigToRestore.entries()].reverse();
  priorConfigToRestore.clear();
  for (const [key, prior] of configEntries) {
    if (!prior.exists) {
      await client.call('settings.delete', { key }).catch(() => {
        failures.push(`the setting ${key}`);
      });
    } else {
      await client.call('settings.set', { key, value: prior.value }).catch(() => {
        failures.push(`the setting ${key}`);
      });
    }
  }
  lifecycle.overrideSessionToRestore = null;
  if (overrideSessionToRestore) {
    const { sessionId } = overrideSessionToRestore;
    const noteStays = (err: unknown): void => {
      // Nothing counts any more in a chat that was deleted, or closed since it moved to another computer.
      if (isRefused(err, 'SESSION_NOT_FOUND') || client.getState().sessions.some(({ id, status }) => id === sessionId && status === 'closed')) return;
      failures.push(`the permission mode, effort and system prompt of the chat ${sessionId}`);
    };
    if (overrideSessionToRestore.previous) {
      await client.call('session.setOverrides', {
        sessionId,
        replace: true,
        ...(overrideSessionToRestore.previous.permissionMode ? { permissionMode: overrideSessionToRestore.previous.permissionMode } : {}),
        ...(overrideSessionToRestore.previous.autonomyLevel ? { autonomyLevel: overrideSessionToRestore.previous.autonomyLevel } : {}),
        ...(overrideSessionToRestore.previous.reasoningEffort ? { reasoningEffort: overrideSessionToRestore.previous.reasoningEffort } : {}),
        ...(overrideSessionToRestore.previous.systemPrompt ? { systemPrompt: overrideSessionToRestore.previous.systemPrompt } : {}),
      }).catch(noteStays);
    } else {
      await client.call('session.setOverrides', { sessionId, clear: true }).catch(noteStays);
    }
  }
  return failures;
}

export async function cleanupCliDaemonSession(
  lifecycle: DaemonSessionLifecycleState,
  errOut: (s: string) => void,
): Promise<void> {
  const {
    client,
    embeddedDaemon,
    ephemeralStandaloneDir,
    bootstrapHostWsUrl,
    bootstrapHostToken,
    connectAgain,
    isStillOnBootstrapHost,
    overrideSessionToRestore,
    priorConfigToRestore,
    transientRuleIds,
  } = lifecycle;
  beginTheEnd();

  const hasTransientCleanup =
    transientRuleIds.length > 0
    || priorConfigToRestore.size > 0
    || overrideSessionToRestore !== null;
  if (client) {
    let cleanupClient: GoodVibesClient | null = null;
    let ownsCleanupClient = false;
    if (hasTransientCleanup) {
      if (isStillOnBootstrapHost() && client.getState().connection === 'connected') {
        cleanupClient = client;
      } else if (connectAgain || bootstrapHostWsUrl) {
        // Never mutate a foreign peer host with the original host's transient rules/config/overrides,
        // and recover when the main client disconnected (e.g. `goodvibes run` with `reconnect: false`):
        // reconnect briefly to the original bootstrap host to restore cleanly instead.
        const access = await lifecycle.renewAccess?.();
        const candidate = connectAgain?.() ?? new GoodVibesClient({
          wsUrl: access?.wsUrl ?? bootstrapHostWsUrl ?? undefined,
          token: access?.token ?? bootstrapHostToken,
          reconnect: false,
          compact: true,
        });
        const connected = await connectOrFail(candidate, bootstrapHostWsUrl ?? '').then(() => true).catch(() => false);
        if (connected) {
          cleanupClient = candidate;
          ownsCleanupClient = true;
        } else {
          candidate.disconnect();
        }
      }
    }
    let cleanupFailures: readonly string[] = [];
    if (cleanupClient) {
      try {
        cleanupFailures = await undoSettingsOfRun(lifecycle, cleanupClient);
      } finally {
        if (ownsCleanupClient) {
          cleanupClient.disconnect();
        }
      }
    } else if (hasTransientCleanup && !embeddedDaemon) {
      cleanupFailures = ['GoodVibes could not be reached any more to take it back'];
    }
    if (cleanupFailures.length > 0 && !embeddedDaemon) {
      errOut(`Warning: What was set for this run alone may still count: ${stripAllAnsi(cleanupFailures.join('; '))}\n`);
    }
    client.disconnect();
  }
  try {
    if (embeddedDaemon) await embeddedDaemon.stop();
  } finally {
    if (ephemeralStandaloneDir) removePassingFolder(ephemeralStandaloneDir);
  }
}
