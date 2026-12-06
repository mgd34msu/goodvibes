import { cliCommandDone, cliCommandRefusal, formatJsonOrText, type CliCommandOutput } from '@goodvibes/engine/terminal-shell/cli-output';
import { commandArgsWithLiteralMarker, optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
export { yesNo, formatJsonOrText } from '@goodvibes/engine/terminal-shell/cli-output';
import { createCliProviderViews } from '@goodvibes/engine/terminal-shell/cli-provider-views';
import { openBrowser } from '@goodvibes/engine/terminal-shell/cli-environment';
import { stableUrlHostForBindHost } from '@goodvibes/engine/platform/platform/pairing';
export { openBrowser } from '@goodvibes/engine/terminal-shell/cli-environment';
import { hasCommandFlag, isPresentConfigValue } from '@goodvibes/engine/terminal-shell/cli-arguments';
export { hasCommandFlag, isPresentConfigValue } from '@goodvibes/engine/terminal-shell/cli-arguments';
import { probeTcp as probe } from '@goodvibes/engine/terminal-shell/service-io';
import { resolveConnectedHostAddress } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-dial';
import { runSetupPairingCommand, runSetupUnpairCommand } from './setup-pair-command.ts';
import { runNativeHeadlessCommand } from './native-headless-command.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { ConfigManager } from '../config/index.ts';
import { readConnectedHostOperatorToken } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-auth';
import { createShellPathService } from '@/runtime/index.ts';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { runCapabilityCommand, type CapabilityCliInvoke } from '@goodvibes/engine/terminal-shell/capability-cli';
import { connectionNeverMade } from '@goodvibes/engine/terminal-shell/cluster-remote-daemon-target';
import { runPsCli, type PsDaemonInvoke } from '@goodvibes/engine/terminal-shell';
import { markCommandLineCall } from '@goodvibes/engine/platform/platform/runtime/client';
import { ConnectedHostVerbError, DaemonVerbNotSentError, createAgentDaemonVerbCaller } from '../runtime/client/daemon-verbs.ts';
import { writeFatalLine } from '../utils/fatal-boot-write.ts';
import type { GoodVibesCliParseResult } from './types.ts';
import { formatProviderAuthRoute } from './provider-auth-routes.ts';
import { cliWithFileWorkHere, daemonStartingInvoke, runSupportBundleCommand } from '@goodvibes/engine/terminal-shell/support-bundle-cli';
import { configuredDaemonIsThisMachine, isThisMachineHost } from '@goodvibes/engine/platform/platform/runtime/client/daemon-target-resolver';
import { parseDaemonOrigin } from '@goodvibes/engine/platform/platform/config/control-plane-base-url';
import { applyRuntimeCommandEndpointFlagOverrides } from './config-overrides.ts';
import { handleImportCommand } from './import-command.ts';
import { handleSessions, handleTasks, renderPairing, renderSubscriptions, runSecrets, taskSubmitRefusal } from './management-commands.ts';
import {
  handleAgentKnowledgeCommand,
  handleAgentKnowledgeShortcutCommand,
  handleCompatCommand,
  handleDelegateCommand,
} from './agent-knowledge-command.ts';
import { handleSkillsCommand } from './skills-command.ts';
import { handleMemoryCommand } from './memory-command.ts';
import { handleProfilesCommand } from './profiles-command.ts';
import { handleCiCommand } from './ci-command.ts';
import { handlePrincipalsCommand } from './principals-command.ts';
import { handleOwnerProfileCommand } from './owner-profile-command.ts';
import { handleChannelProfilesCommand } from './channel-profiles-command.ts';
import { handleWorkspacesCommand } from './workspaces-command.ts';
import { handleBrowserCommand } from './browser-command.ts';
import { handlePluginBundlesCommand } from '@goodvibes/engine/terminal-shell/plugin-bundles-command';
import { installPluginFromGitSpec } from '@goodvibes/engine/terminal-shell/plugin-git-install';
import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { collectDaemonRemoteDiscoverySources, discoverRemoteNodes, readLocalTailscaleStatusJson } from '@goodvibes/engine/platform/platform/runtime/remote';
import { handleRelayCommand } from './relay-command.ts';
import { handleFleetCommand } from './fleet-command.ts';
import { DAEMON_STATE_SURFACE_ROOT } from '@goodvibes/engine/platform/platform/daemon/lifecycle-marker';
import { GOODVIBES_AGENT_SURFACE_ROOT } from '../config/surface.ts';
import { withProviderServices, type OneShotProviderServices } from './one-shot-services.ts';
import { dialHostForConfiguredHost } from '@goodvibes/engine/terminal-shell/agent-turn/connected-host-dial';

const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

export interface CliCommandRuntime {
  readonly cli: GoodVibesCliParseResult;
  readonly configManager: ConfigManager;
  readonly workingDirectory: string;
  readonly homeDirectory: string;
}

interface CliCommandResult {
  readonly handled: boolean;
  readonly exitCode: number;
}

/** `do` and `find` reach the connected host the way every Agent verb does (runtime/client/daemon-verbs.ts). */
function agentCapabilityInvoke(runtime: CliCommandRuntime): CapabilityCliInvoke {
  const caller = createAgentDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory });
  // A `do` has no time limit of its own: its act may wait on the owner's card, answered in a program or the web; Ctrl+C withdraws it.
  const waiting = createAgentDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory, invokeSignal: () => new AbortController().signal });
  // A host on another machine: a bundle's or a moved setup's file is read and written on this computer (bundle-file-work.ts).
  return cliWithFileWorkHere(async (methodId, input, options) => {
    try {
      return { ok: true, data: await (methodId === 'capabilities.run' ? waiting : caller).invoke(methodId, input, { explicitUserRequest: options.explicitUserRequest,
        // A `do` says on standard error when its act starts waiting on a card, as the terminal app's does.
        ...(methodId === 'capabilities.run' ? { waitingLines: true } : {}) }) };
    } catch (error) {
      const code = (error as { readonly code?: unknown } | null)?.code;
      // The host's own refusal, in its words and with its next step, as `goodvibes do` and `goodvibes-daemon do` print it.
      if (error instanceof ConnectedHostVerbError && error.said && error.code !== 'AUTH_REQUIRED') {
        return { ok: false, code: typeof code === 'string' ? code : 'refused', error: error.said.error, fix: error.said.next ?? '' };
      }
      const message = summarizeError(error).replace(/^'[^']+' failed:\s*/, '');
      // No host token on this machine (connected-host-auth.ts connectedHostTokenRequiredMessage): its daemon never ran,
      // so it is started as a stopped one is (support-bundle-cli.ts daemonStartingInvoke).
      if (error instanceof DaemonVerbNotSentError && message.includes('there is no host token') && configuredDaemonIsThisMachine(runtime.configManager)) {
        return { ok: false, code: 'token-missing', error: message, fix: `${runtime.cli.binary} status shows the connected host` };
      }
      // No answer at all (the connection was refused or dropped): the host was not reached, so nothing was sent to it.
      const unreached = !(error instanceof ConnectedHostVerbError) && !(error instanceof DaemonVerbNotSentError) && (error as { readonly name?: unknown } | null)?.name !== 'TimeoutError';
      if (unreached) {
        // The words `goodvibes do` and `goodvibes-daemon do` say (cluster-remote-daemon-target.ts callDaemonVerb): who was
        // not reached, why, and for a change whether it may have been applied.
        const where = configuredDaemonIsThisMachine(runtime.configManager) ? 'the daemon on this machine' : 'the connected host';
        const change = methodId !== 'capabilities.find'
          ? (connectionNeverMade(error) ? ' Nothing was sent, so nothing was changed.' : ' This change may or may not have been applied: check before repeating it.')
          : '';
        return { ok: false, code: 'unreachable', error: `could not reach ${where}`, fix: `${runtime.cli.binary} status shows the connected host (${message})${change}` };
      }
      return { ok: false, code: typeof code === 'string' ? code : 'refused', error: message, fix: `${runtime.cli.binary} status shows the connected host` };
    }
  }, () => !configuredDaemonIsThisMachine(runtime.configManager), runtime.workingDirectory);
}

export function getNestedValue(source: unknown, key: string): unknown {
  let cursor = source;
  for (const part of key.split('.')) {
    if (cursor == null || typeof cursor !== 'object') return undefined;
    cursor = Reflect.get(cursor, part);
  }
  return cursor;
}

/**
 * Where THIS process connects to probe a listener on this machine: the
 * wildcard→loopback mapping of connected-host-dial.ts.
 */
const connectHostForBindHost = dialHostForConfiguredHost;

/**
 * Where ANOTHER machine dials, a pairing QR code, a phone-facing link: the
 * engine's stable-host rule, the same one the daemon and the TUI print. A
 * wildcard resolves away from loopback, because loopback on the other device
 * is the other device. Deliberately not the function above.
 */
export function urlHostForBindHost(host: string): string {
  return stableUrlHostForBindHost(host).host;
}

export function probeTcp(host: string, port: number, timeoutMs = 750): Promise<boolean> {
  return probe(host, port, timeoutMs, connectHostForBindHost);
}

export function readAuthPaths(runtime: CliCommandRuntime) {
  const shellPaths = createShellPathService({
    workingDirectory: runtime.workingDirectory,
    homeDirectory: runtime.homeDirectory,
  });
  const userStorePath = shellPaths.resolveUserPath(DAEMON_STATE_SURFACE_ROOT, 'auth-users.json');
  const bootstrapCredentialPath = shellPaths.resolveUserPath(DAEMON_STATE_SURFACE_ROOT, 'auth-bootstrap.txt');
  const operatorToken = readConnectedHostOperatorToken(runtime.homeDirectory, resolveConnectedHostAddress(runtime.configManager).baseUrl);
  return {
    userStorePath,
    userStorePresent: existsSync(userStorePath),
    bootstrapCredentialPath,
    bootstrapCredentialPresent: existsSync(bootstrapCredentialPath),
    operatorTokenPath: operatorToken.path,
    operatorTokenPresent: operatorToken.present && Boolean(operatorToken.token),
  };
}

export async function runNonInteractiveAgent(runtime: CliCommandRuntime): Promise<number> {
  return runNativeHeadlessCommand(runtime);
}

async function renderAuth(runtime: CliCommandRuntime): Promise<CliCommandOutput> {
  const optionArgs = optionArgsOf(runtime.cli);
  const literalArgs = runtime.cli.literalArgs ?? [];
  if (optionArgs.length === 0 && literalArgs.length > 0) {
    return cliCommandRefusal(runtime.cli, 'usage', 'Usage: goodvibes-agent auth [status|review|users|sessions]');
  }
  const [sub = 'status'] = optionArgs;
  const blocked = new Set([
    'add-user',
    'add',
    'delete-user',
    'remove-user',
    'rotate-password',
    'passwd',
    'revoke-session',
    'revoke-sessions',
    'clear-bootstrap',
  ]);
  if (blocked.has(sub)) {
    // A verb this binary does not take is a command-line error: exit 2, as for any usage refusal.
    return {
      ...cliCommandRefusal(runtime.cli, 'unsupported_in_agent', [
        'Unsupported: connected-host auth user/session administration is outside GoodVibes Agent.',
        'GoodVibes Agent does not create, delete, rotate, revoke, or clear connected-host users, sessions, or bootstrap credentials.',
        'Use the owning GoodVibes host for auth administration.',
      ].join('\n'), ['Use the owning GoodVibes host for auth administration.']),
      exitCode: 2,
    };
  }
  if (
    optionArgs.length > 1
    || literalArgs.length > 0
    || (sub !== 'status' && sub !== 'review' && sub !== 'list' && sub !== 'users' && sub !== 'sessions')
  ) {
    return cliCommandRefusal(runtime.cli, 'usage', 'Usage: goodvibes-agent auth [status|review|users|sessions]');
  }
  const paths = readAuthPaths(runtime);
  const value = {
    authOwner: 'external-runtime',
    operatorTokenPresent: paths.operatorTokenPresent,
    operatorTokenPath: paths.operatorTokenPath,
    compatibilityUserStorePresent: paths.userStorePresent,
    compatibilityUserStorePath: paths.userStorePath,
    compatibilityBootstrapCredentialPresent: paths.bootstrapCredentialPresent,
    compatibilityBootstrapCredentialPath: paths.bootstrapCredentialPath,
    permissionMode: runtime.configManager.get('permissions.mode'),
  };
  if (sub === 'users' || sub === 'sessions') {
    return cliCommandDone(formatJsonOrText(runtime.cli)(
      value,
      [
        `GoodVibes Agent auth ${sub}`,
        '  owner connected GoodVibes host',
        `  operator token ${paths.operatorTokenPresent ? 'present' : 'missing'}`,
        `  operator token path ${paths.operatorTokenPath}`,
        `  ${sub} managed outside Agent`,
        '  Agent does not enumerate or mutate connected-host users/sessions from the local CLI.',
      ].join('\n'),
    ));
  }
  return cliCommandDone(formatJsonOrText(runtime.cli)(
    value,
    [
      'GoodVibes Agent auth',
      '  owner connected GoodVibes host',
      `  permission mode ${String(value.permissionMode)}`,
      `  operator token ${paths.operatorTokenPresent ? 'present' : 'missing'} (${paths.operatorTokenPath})`,
      `  compatibility user store ${paths.userStorePresent ? 'present' : 'missing'} (${paths.userStorePath})`,
      `  compatibility bootstrap credential ${paths.bootstrapCredentialPresent ? 'present' : 'missing'} (${paths.bootstrapCredentialPath})`,
      '  connected-host user/session administration outside Agent',
      '  next goodvibes-agent providers',
      '  next goodvibes-agent subscription providers',
    ].join('\n'),
  ));
}

async function runAgentPs(runtime: CliCommandRuntime): Promise<number> {
  markCommandLineCall('agent');
  const json = runtime.cli.flags.outputFormat === 'json';
  const endpointErrors = applyRuntimeCommandEndpointFlagOverrides(runtime.configManager, 'ps', runtime.cli.flags);
  if (endpointErrors.length > 0) {
    const message = endpointErrors.join(' ');
    if (json) {
      console.log(JSON.stringify({ ok: false, code: 'PARSE_ERROR', error: message }, null, 2));
    } else {
      console.error(`${runtime.cli.binary || 'goodvibes-agent'} ps: ${message}`);
    }
    return 2;
  }
  const address = resolveConnectedHostAddress(runtime.configManager);
  if (address.refusal) {
    if (json) {
      console.log(JSON.stringify({ ok: false, code: 'invalid-host', error: address.refusal }, null, 2));
    } else {
      console.error(`${runtime.cli.binary || 'goodvibes-agent'} ps: ${address.refusal}`);
    }
    return 1;
  }
  const targetUrl = address.baseUrl;
  const parsedTarget = parseDaemonOrigin(targetUrl);
  const targetIsLocal = parsedTarget
    ? isThisMachineHost(parsedTarget.host)
    : configuredDaemonIsThisMachine(runtime.configManager);
  const caller = createAgentDaemonVerbCaller({
    configManager: runtime.configManager,
    homeDirectory: runtime.homeDirectory,
    ownerPress: true,
  });
  const invoke: PsDaemonInvoke = async <T = unknown>(
    methodId: string,
    input: Record<string, unknown>,
    options: { readonly readOnly?: boolean; readonly explicitUserRequest?: boolean },
  ) => {
    try {
      const data = await caller.invoke(methodId, input, {
        ...(options.explicitUserRequest ? { explicitUserRequest: true } : {}),
      });
      return { ok: true, data: data as T };
    } catch (error) {
      const code = (error as { readonly code?: unknown } | null)?.code;
      if (error instanceof ConnectedHostVerbError && error.said && error.code !== 'AUTH_REQUIRED') {
        return {
          ok: false,
          code: typeof code === 'string' ? code : 'refused',
          error: error.said.error,
          fix: error.said.next ?? '',
        };
      }
      const message = summarizeError(error).replace(/^'[^']+' failed:\s*/, '');
      const errorName = (error as { readonly name?: unknown } | null)?.name;
      const isTimeout = errorName === 'TimeoutError';
      const isNetworkUnreachable = !(error instanceof ConnectedHostVerbError)
        && !(error instanceof DaemonVerbNotSentError)
        && !isTimeout
        && (connectionNeverMade(error) || error instanceof TypeError);
      if (isNetworkUnreachable) {
        return {
          ok: false,
          code: 'unreachable',
          error: targetIsLocal
            ? `daemon is not running (could not reach ${targetUrl})`
            : `daemon is not reachable at ${targetUrl}`,
          fix: targetIsLocal
            ? 'start the GoodVibes daemon (`goodvibes-daemon serve` or `goodvibes service start`)'
            : `${runtime.cli.binary} status shows the connected host (${message})`,
        };
      }
      if (isTimeout) {
        return {
          ok: false,
          code: 'timeout',
          error: message,
          fix: `${runtime.cli.binary} status shows the connected host`,
        };
      }
      return {
        ok: false,
        code: typeof code === 'string' ? code : 'refused',
        error: message,
        fix: `${runtime.cli.binary} status shows the connected host`,
      };
    }
  };
  return runPsCli({
    program: runtime.cli.binary || 'goodvibes-agent',
    args: commandArgsWithLiteralMarker(runtime.cli),
    json,
    targetUrl,
    cwd: runtime.workingDirectory,
    invoke,
    stdout: (text) => { console.log(text); },
    stderr: (text) => { console.error(text); },
  });
}

function parseOnboardingOptionArgs(optionArgs: readonly string[]): {
  readonly positionals: readonly string[];
  readonly firstPositionalIndex: number;
} {
  const positionals: string[] = [];
  let firstPositionalIndex = -1;
  for (let i = 0; i < optionArgs.length; i += 1) {
    const token = optionArgs[i]!;
    if (token === '--with-code') continue;
    if (token === '--name') {
      const next = optionArgs[i + 1];
      if (next !== undefined && !next.startsWith('--')) i += 1;
      continue;
    }
    if (token.startsWith('--name=')) continue;
    if (token.startsWith('-') && token !== '-') continue;
    if (firstPositionalIndex < 0) firstPositionalIndex = i;
    positionals.push(token);
  }
  return { positionals, firstPositionalIndex };
}

interface ParsedPluginOptionArgs {
  readonly positionals: readonly string[];
  readonly firstPositionalIndex: number;
  readonly yes: boolean;
  readonly ref: string | undefined;
  readonly sha256: string | undefined;
  readonly error: string | undefined;
}

function parsePluginOptionArgs(optionArgs: readonly string[]): ParsedPluginOptionArgs {
  const positionals: string[] = [];
  let firstPositionalIndex = -1;
  let yes = false;
  let ref: string | undefined;
  let sha256: string | undefined;
  for (let i = 0; i < optionArgs.length; i += 1) {
    const token = optionArgs[i]!;
    if (token === '--yes' || token === '-y') {
      yes = true;
      continue;
    }
    if (token === '--ref' || token.startsWith('--ref=')) {
      if (ref !== undefined) {
        return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref may only be given once.' };
      }
      if (token === '--ref') {
        const next = optionArgs[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref requires a value.' };
        }
        ref = next;
        i += 1;
      } else {
        const val = token.slice('--ref='.length);
        if (val.length === 0) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--ref requires a value.' };
        }
        ref = val;
      }
      continue;
    }
    if (token === '--sha256' || token.startsWith('--sha256=')) {
      if (sha256 !== undefined) {
        return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 may only be given once.' };
      }
      if (token === '--sha256') {
        const next = optionArgs[i + 1];
        if (next === undefined || next.length === 0 || next.startsWith('-')) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 requires a value.' };
        }
        sha256 = next;
        i += 1;
      } else {
        const val = token.slice('--sha256='.length);
        if (val.length === 0) {
          return { positionals, firstPositionalIndex, yes, ref, sha256, error: '--sha256 requires a value.' };
        }
        sha256 = val;
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      return { positionals, firstPositionalIndex, yes, ref, sha256, error: `Unknown option: ${sanitizeCliText(token)}` };
    }
    if (firstPositionalIndex < 0) firstPositionalIndex = i;
    positionals.push(token);
  }
  return { positionals, firstPositionalIndex, yes, ref, sha256, error: undefined };
}

export async function handleGoodVibesCliCommand(runtime: CliCommandRuntime): Promise<CliCommandResult> {
  try {
    switch (runtime.cli.command) {
      case 'onboarding': {
        const onboardingOptionArgs = optionArgsOf(runtime.cli);
        const literalArgs = runtime.cli.literalArgs ?? [];
        if (onboardingOptionArgs.length === 0 && literalArgs.length === 0) {
          return { handled: false, exitCode: 0 };
        }
        const { positionals, firstPositionalIndex } = parseOnboardingOptionArgs(onboardingOptionArgs);
        const onboardingSub = positionals[0];
        if (onboardingSub === 'pair') {
          const normalizedOptionArgs = firstPositionalIndex > 0
            ? [
                onboardingOptionArgs[firstPositionalIndex]!,
                ...onboardingOptionArgs.slice(0, firstPositionalIndex),
                ...onboardingOptionArgs.slice(firstPositionalIndex + 1),
              ]
            : onboardingOptionArgs;
          const pairRuntime = firstPositionalIndex > 0
            ? { ...runtime, cli: { ...runtime.cli, commandArgs: [...normalizedOptionArgs, ...literalArgs] } }
            : runtime;
          return { handled: true, exitCode: await runSetupPairingCommand(pairRuntime) };
        }
        if (onboardingSub === 'unpair') return { handled: true, exitCode: await runSetupUnpairCommand(runtime) };
        const refusal = cliCommandRefusal(runtime.cli, 'usage', `Usage: ${runtime.cli.binary} onboarding [status|preflight|pair|unpair]`);
        console.log(refusal.output);
        return { handled: true, exitCode: 2 };
      }
      case 'run':
        return { handled: true, exitCode: await runNonInteractiveAgent(runtime) };
      case 'providers': {
        const result = await renderProviders(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'models': {
        const result = await renderModels(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'auth': {
        const result = await renderAuth(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'compat': {
        const result = await handleCompatCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'profiles': {
        const result = await handleProfilesCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'skills': {
        const result = await handleSkillsCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'memory': {
        const result = await handleMemoryCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'ci': {
        const result = await handleCiCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'principals': {
        const result = await handlePrincipalsCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'owner-profile': {
        // Only a terminal is certain to be the owner reading. Captured stdout (a
        // pipe, or a shell tool a model drives) is treated as model-visible, so
        // the People section is counted there and listed only on a terminal.
        const result = await handleOwnerProfileCommand(runtime, { outputEntersModelContext: process.stdout.isTTY !== true });
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'channel-profiles': {
        const result = await handleChannelProfilesCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'workspaces': {
        const result = await handleWorkspacesCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'remote': {
        const optionArgs = optionArgsOf(runtime.cli);
        const literalArgs = runtime.cli.literalArgs ?? [];
        const sub = optionArgs[0]?.toLowerCase();
        if (optionArgs.length === 1 && literalArgs.length === 0 && sub === 'discover') {
          const tailscaleStatusJson = readLocalTailscaleStatusJson();
          const daemonVerbs = createAgentDaemonVerbCaller({
            configManager: runtime.configManager,
            homeDirectory: runtime.homeDirectory,
            invokeTimeoutMs: 2_000,
          });
          const daemonSources = await collectDaemonRemoteDiscoverySources(daemonVerbs);
          const nodes = discoverRemoteNodes({
            ...(tailscaleStatusJson ? { tailscaleStatusJson } : {}),
            ...daemonSources,
          });
          const output = formatJsonOrText(runtime.cli)(
            { nodes },
            nodes.length === 0
              ? 'No remote SSH, Tailscale, or cluster/daemon nodes discovered (checked ~/.ssh/config, tailscale status, and daemon peer/cluster registries).'
              : [
                  `Discovered remote nodes (${nodes.length})`,
                  ...nodes.map((node) => {
                    const userPart = node.user ? `${sanitizeCliText(node.user)}@` : '';
                    const portPart = node.port ? `:${node.port}` : '';
                    const state = node.online ? 'online' : 'offline';
                    const sourcesLabel = node.sources.length > 0 ? node.sources.map(sanitizeCliText).join('+') : sanitizeCliText(node.source);
                    return `  ${sanitizeCliText(node.label)}  [${sourcesLabel}, ${state}]  ${userPart}${sanitizeCliText(node.address)}${portPart}`;
                  }),
                ].join('\n'),
          );
          console.log(output);
          return { handled: true, exitCode: 0 };
        }
        const refusal = cliCommandRefusal(
          runtime.cli,
          'usage',
          `Usage: ${runtime.cli.binary} remote discover [--json]`,
          [
            `Run "${runtime.cli.binary} remote discover" to list SSH (~/.ssh/config), Tailscale, and cluster/daemon peer nodes, or connect directly with "${runtime.cli.binary} --ssh <user@host>".`,
          ],
        );
        console.log(refusal.output);
        return { handled: true, exitCode: 2 };
      }
      case 'relay': {
        const result = await handleRelayCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'browser': {
        const result = await handleBrowserCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'plugin': {
        const json = runtime.cli.flags.outputFormat === 'json';
        const usageRefusal = (usage: string): CliCommandOutput => ({
          output: json ? JSON.stringify({ ok: false, code: 'usage', error: usage }, null, 2) : usage,
          exitCode: 2,
        });
        const optionArgs = optionArgsOf(runtime.cli);
        const literalArgs = runtime.cli.literalArgs ?? [];
        const parsed = parsePluginOptionArgs(optionArgs);
        if (parsed.error) {
          const refusal = usageRefusal(parsed.error);
          console.log(refusal.output);
          return { handled: true, exitCode: refusal.exitCode };
        }
        const { positionals: preLiteralPositionals, firstPositionalIndex } = parsed;
        const [sub, ...restPositionals] = preLiteralPositionals;
        const positionals = [...restPositionals, ...literalArgs];
        const result = sub === 'install'
          ? (() => {
              if (parsed.sha256 !== undefined) {
                return usageRefusal(
                  `--sha256 is only supported by "${runtime.cli.binary} plugin bundles install"; "${runtime.cli.binary} plugin install" does not accept --sha256.`,
                );
              }
              if (positionals.length !== 1) {
                return usageRefusal(`Usage: ${runtime.cli.binary} plugin install git:<url>[@ref] [--ref <ref>] [--yes]`);
              }
              return installPluginFromGitSpec({
                spec: positionals[0]!,
                ...(parsed.ref !== undefined ? { ref: parsed.ref } : {}),
                binary: runtime.cli.binary,
                confirmed: parsed.yes,
                json,
                homeDirectory: runtime.homeDirectory,
                trustHint: (name) => `raise tier in Tools and extensions → Plugins ("Set what it may do") or via 'goodvibes plugin trust ${name} limited' if needed`,
              });
            })()
          : sub === 'bundles'
          ? await handlePluginBundlesCommand(
              runtime,
              (() => {
                const bundlesOptionArgs = [
                  ...optionArgs.slice(0, firstPositionalIndex),
                  ...optionArgs.slice(firstPositionalIndex + 1),
                ];
                return literalArgs.length > 0 ? [...bundlesOptionArgs, '--', ...literalArgs] : bundlesOptionArgs;
              })(),
              {
                binary: runtime.cli.binary,
                confirmed: false,
                trustHint: (name) => `Tools and extensions → Plugins ("Set what it may do") or 'goodvibes plugin trust ${name} limited'`,
              },
            )
          : usageRefusal(`Usage: ${runtime.cli.binary} plugin install git:<url>[@ref] [--ref <ref>] [--yes] | bundles browse <index-url-or-file>|install <ref> --sha256 <pin> [--ref <git-ref>] [--yes]|uninstall <id>|list`);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'fleet': {
        const result = await handleFleetCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'knowledge': {
        const result = await handleAgentKnowledgeCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      // A capability by id, and the capabilities that serve a need: the connected host's capabilities.run and capabilities.find.
      case 'do':
      case 'find':
        return { handled: true, exitCode: await runCapabilityCommand({
          program: 'goodvibes-agent', verb: runtime.cli.command, args: commandArgsWithLiteralMarker(runtime.cli), json: runtime.cli.flags.outputFormat === 'json', caller: 'agent',
          // The daemon on this machine is started first when it is stopped, as the programs and the bundle forms do.
          invoke: daemonStartingInvoke(agentCapabilityInvoke(runtime), runtime), workingDirectory: runtime.workingDirectory,
        }) };
      case 'ask':
      case 'search': {
        const result = await handleAgentKnowledgeShortcutCommand(runtime, runtime.cli.command);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'delegate': {
        const result = await handleDelegateCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'subscription': {
        const result = await renderSubscriptions(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'secrets': {
        const result = await runSecrets(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'sessions': {
        const result = await handleSessions(runtime);
        if (result === null) return { handled: false, exitCode: 0 };
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'tasks': {
        // Submitting is refused here, where that is known: the Agent's task workflow belongs to the host.
        if (optionArgsOf(runtime.cli)[0] === 'submit') {
          const refusal = taskSubmitRefusal();
          console.log(runtime.cli.flags.outputFormat === 'json' ? JSON.stringify(refusal, null, 2) : refusal.text);
          return { handled: true, exitCode: 2 };
        }
        const result = await handleTasks(runtime);
        if (result.output) console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      case 'ps':
        return { handled: true, exitCode: await runAgentPs(runtime) };
      case 'pair': {
        const endpointErrors = applyRuntimeCommandEndpointFlagOverrides(runtime.configManager, 'pair', runtime.cli.flags);
        if (endpointErrors.length > 0) {
          const refusal = cliCommandRefusal(runtime.cli, 'usage', endpointErrors.join(' '));
          console.log(refusal.output);
          return { handled: true, exitCode: refusal.exitCode };
        }
        const result = await renderPairing(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      // The support bundle is the daemon's: bundle.export, bundle.inspect and bundle.import, as `do` runs them.
      case 'bundle':
        return { handled: true, exitCode: await runSupportBundleCommand({
          binary: runtime.cli.binary, command: 'bundle', caller: 'agent', args: commandArgsWithLiteralMarker(runtime.cli),
          json: runtime.cli.flags.outputFormat === 'json', yes: false,
          invoke: agentCapabilityInvoke(runtime), configManager: runtime.configManager, workingDirectory: runtime.workingDirectory,
        }) };
      case 'import': {
        const result = await handleImportCommand(runtime);
        console.log(result.output);
        return { handled: true, exitCode: result.exitCode };
      }
      default:
        return { handled: false, exitCode: 0 };
    }
  } catch (error) {
    const message = summarizeError(error);
    if (runtime.cli.flags.outputFormat === 'json') {
      console.log(JSON.stringify({ ok: false, kind: 'command_failed', error: message }, null, 2));
    } else {
      // The catch-all for every CLI subcommand failure, and the last write before
      // entrypoint.ts exits on the returned code. Straight to the descriptor, for
      // the same reason the fatal startup report is: see utils/fatal-boot-write.ts.
      writeFatalLine(message);
    }
    return { handled: true, exitCode: 1 };
  }
}

const { renderProviders, renderModels } = createCliProviderViews<CliCommandRuntime, OneShotProviderServices>(withProviderServices, {
  surface: 'agent',
  enrichModelFamilies: false,
  syntheticCatalog: false,
  inlineReceipts: false,
  binary: (runtime) => runtime.cli.binary,
  formatProviderAuthRoute,
});
