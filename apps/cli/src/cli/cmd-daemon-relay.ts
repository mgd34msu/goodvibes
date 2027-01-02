import { randomUUID } from 'node:crypto';
import { GoodVibesClient, nameOfProgram, type ClientAccess, type GoodVibesClientOptions } from '@goodvibes/client-runtime';
import type { ShellSnapshot } from '@goodvibes/contracts';
import type { RunningDaemon, ServiceStart } from '@goodvibes/daemon';
import { emitUsageError, type ParsedCliArgs } from '../cli-args.ts';
import {
  accessNow,
  bootstrapDaemonConnection,
  handleDaemonOrWebCommand,
  handleRelayCommand,
  isDisallowedSshDriverSetting,
  runningService,
} from '../cli-daemon-bootstrap.ts';
import { createSwitchableGoodVibesClient } from '../cli-hosts.ts';
import { beginTheEnd, CommandClient } from '../command-client.ts';
import { removePassingFolder } from '../ephemeral-services.ts';
import { storedSettingLine, type StoredSetting } from '../stored-setting-line.ts';
import { stripAllAnsi } from '../tui/ansi-sanitize.ts';
import type { CliRunOptions } from './cmd-mcp.ts';

export interface DaemonSessionLifecycleState {
  embeddedDaemon: RunningDaemon | null;
  ephemeralStandaloneDir: string | null;
  client: GoodVibesClient | null;
  /** Address and key of the service as it runs now. Unset when it runs inside this process. */
  renewAccess: (() => Promise<ClientAccess | null>) | undefined;
  isStillOnBootstrapHost: () => boolean;
  /** Goes with what is set for this run alone, so that the service takes it back. */
  readonly runId: string;
  hasSetForRun: boolean;
  /** What `-c` says and the service keeps with the connection, where nobody else sees it. */
  readonly settingsOfConnection: Map<string, unknown>;
}

export function createDaemonSessionLifecycleState(): DaemonSessionLifecycleState {
  return {
    embeddedDaemon: null,
    ephemeralStandaloneDir: null,
    client: null,
    renewAccess: undefined,
    isStillOnBootstrapHost: () => true,
    runId: randomUUID(),
    hasSetForRun: false,
    settingsOfConnection: new Map(),
  };
}

/** Goes along with a call that sets something for this run alone. */
export function forThisRun(lifecycle: DaemonSessionLifecycleState): { readonly forRun: string } {
  lifecycle.hasSetForRun = true;
  return { forRun: lifecycle.runId };
}

/** Another setting for this run alone. Gives the line to say when another value counts than this one. */
export async function setForThisRun(lifecycle: DaemonSessionLifecycleState, client: GoodVibesClient, key: string, value: unknown): Promise<string | undefined> {
  const answer = await client.call<(StoredSetting & { readonly isOfConnection?: boolean }) | null>('settings.set', { key, value, ...forThisRun(lifecycle) });
  if (answer?.isOfConnection) lifecycle.settingsOfConnection.set(key, value);
  return answer?.note === undefined ? undefined : storedSettingLine(key, answer);
}

/** When the service was out of reach for a while, it has taken back what was set for this run. It gives that again. */
export function rejoinWhenBack(lifecycle: DaemonSessionLifecycleState, client: GoodVibesClient): void {
  const isThere = (): boolean => client.getState().connection === 'connected' && lifecycle.isStillOnBootstrapHost();
  let wasThere = isThere();
  client.subscribeState(() => {
    const isBack = isThere() && !wasThere;
    wasThere = isThere();
    if (!isBack || !lifecycle.hasSetForRun) return;
    void client.call('run.rejoin', { id: lifecycle.runId }).catch(() => {});
    for (const [key, value] of lifecycle.settingsOfConnection) void setForThisRun(lifecycle, client, key, value).catch(() => {});
  });
}

/** Whether the chat opens over the whole terminal, and not line by line. */
export function opensFullScreen({ options, parsed }: { readonly options: CliRunOptions; readonly parsed: ParsedCliArgs }): boolean {
  return (options.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY))
    && !parsed.noAltScreen
    && process.env['TERM'] !== 'dumb'
    && !options.stdout;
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

  // Asking how the service is does not start one.
  if (parsed.command === 'status' && parsed.subArgs.length === 0 && !parsed.standalone && !parsed.sshTarget && !options.standaloneDaemonOptions && !await runningService(dataDir)) {
    out(parsed.output === 'text' ? 'The GoodVibes service does not run. "goodvibes" starts it by itself.\n' : `${JSON.stringify({ connected: false }, null, 2)}\n`);
    return 0;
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
  const opensChat = parsed.command === 'tui' || (parsed.command === 'sessions' && parsed.subArgs[0] === 'resume');
  const isLongLivedClient = opensChat || Boolean(parsed.watch);
  // An editor keeps its `goodvibes acp` for as long as it runs
  const staysOpen = isLongLivedClient || parsed.command === 'acp';
  const conn = await bootstrapDaemonConnection({
    standalone: parsed.standalone,
    sshTarget: parsed.sshTarget,
    dataDir,
    standaloneDaemonOptions: options.standaloneDaemonOptions,
    staysOpen,
  });
  const wsUrl = conn.wsUrl;
  const token = conn.token;
  lifecycle.embeddedDaemon = conn.embeddedDaemon;
  lifecycle.ephemeralStandaloneDir = conn.ephemeralStandaloneDir;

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
  if (!conn.embeddedDaemon) lifecycle.renewAccess = accessNow(options.standaloneDaemonOptions?.dataDir ?? dataDir);
  const clientOptions: GoodVibesClientOptions = {
    wsUrl,
    ...(derivedHttpBaseUrl ? { httpBaseUrl: derivedHttpBaseUrl } : {}),
    token,
    ...(lifecycle.renewAccess ? { renewAccess: lifecycle.renewAccess } : {}),
    reconnect: staysOpen,
    compact: true,
    // `goodvibes run` hands on what comes in, with all of it
    ...(isLongLivedClient ? { showsFiles: false } : {}),
    // Only the way to another computer can be slow
    textsOnce: opensChat && parsed.sshTarget !== undefined && opensFullScreen({ options, parsed }),
  };
  const switchableClient = createSwitchableGoodVibesClient(
    isLongLivedClient ? new GoodVibesClient(clientOptions) : new CommandClient(clientOptions, input.errOut),
  );
  const activeClient = switchableClient.client;
  lifecycle.client = activeClient;
  await activeClient.connect();
  if (clientOptions.reconnect) rejoinWhenBack(lifecycle, activeClient);
  const snapshot = await activeClient.call<ShellSnapshot>('shell.snapshot', {});

  return { wsUrl, token, switchableClient, activeClient, snapshot };
}

/** What was set for this run alone goes back. The service does it by itself once the connection has ended, should this not reach it. */
export async function undoSettingsOfRun(lifecycle: DaemonSessionLifecycleState, client: GoodVibesClient): Promise<void> {
  if (!lifecycle.hasSetForRun || client.getState().connection !== 'connected') return;
  lifecycle.hasSetForRun = false;
  await client.call('run.end', { id: lifecycle.runId }).catch(() => {});
}

export async function cleanupCliDaemonSession(lifecycle: DaemonSessionLifecycleState): Promise<void> {
  const { client, embeddedDaemon, ephemeralStandaloneDir, isStillOnBootstrapHost } = lifecycle;
  beginTheEnd();
  if (client) {
    if (isStillOnBootstrapHost()) await undoSettingsOfRun(lifecycle, client);
    client.disconnect();
  }
  try {
    if (embeddedDaemon) await embeddedDaemon.stop();
  } finally {
    if (ephemeralStandaloneDir) removePassingFolder(ephemeralStandaloneDir);
  }
}
