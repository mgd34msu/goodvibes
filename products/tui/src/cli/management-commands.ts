import { createCliSecretsCommand } from '@goodvibes/engine/terminal-shell/cli-secrets-command';
import { createCliWorkspaceCommands } from '@goodvibes/engine/terminal-shell/cli-workspace-commands';
import { createCliSubscriptionView } from '@goodvibes/engine/terminal-shell/cli-subscription-view';
import { cliCommandRefusal } from '@goodvibes/engine/terminal-shell/cli-output';
import { stripAllAnsi } from '@goodvibes/engine/terminal-shell/ansi-sanitize';
import { optionArgsOf } from '@goodvibes/engine/terminal-shell/cli-parser-engine';
import { join } from 'node:path';
import { createRuntimeSecretsManager, resolveDaemonEnabled, resolveGoodVibesDaemonHome } from '@goodvibes/engine/platform/platform/config';
import { GOODVIBES_TUI_SURFACE_ROOT } from '../config/surface.ts';
import {
  generateQrMatrix,
  renderQrToString,
  PAIRING_HANDOFF_OFFER_KINDS,
  type PairingHandoffOfferKind,
} from '@goodvibes/engine/platform/platform/pairing';
import { formatPairingOffers, formatPostureCapabilities, pairingNoWebUiLines, pairingPostureNotice, pairingReadySteps, pairingThisMachineLines, pairingUnreachableLines, SERVE_TO_NETWORK_QUESTION, type OriginPosture } from '@goodvibes/engine/platform/platform/pairing';
import { buildLanHttpsGuidanceLines } from '@goodvibes/engine/terminal-shell/guided-https';

const UNTRUSTED_CLI_CTRL_AND_BIDI_RE = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

function sanitizeCliText(raw: string): string {
  return stripAllAnsi(raw).replace(UNTRUSTED_CLI_CTRL_AND_BIDI_RE, ' ').replace(/\s+/g, ' ').trim();
}

/** The ordinary ask of a terminal command, opening on No (`[y/N]`). */
async function askYesNoOnTerminal(question: string): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim()); } finally { rl.close(); }
}
import { defaultPairingTokenName } from '@goodvibes/engine/platform/platform/pairing';
import { formatHttpOrigin, pairingOriginUsesStableHost, refreshStableHostInputs, resolvePairingWebOrigin, resolveWebUiOrigin, stableUrlHostForBindHost } from '@goodvibes/engine/platform/platform/pairing';
import { formatRuntimeEndpointBinding, resolveRuntimeEndpointBinding } from '@goodvibes/engine/terminal-shell';
import { classifyBindPosture, isNetworkFacing } from '@goodvibes/engine/terminal-shell';
import type { CliCommandRuntime } from '@goodvibes/engine/terminal-shell';
import type { DaemonVerbCaller } from '@goodvibes/engine/platform/platform/runtime/client';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils';
import { collectDaemonRemoteDiscoverySources, discoverRemoteNodes, readLocalTailscaleStatusJson } from '@goodvibes/engine/platform/platform/runtime/remote';
import { createNetworkFetch } from '@goodvibes/engine/platform/platform/runtime/network/outbound';
import { resolveRemoteDaemonTarget, type RemoteDaemonTarget } from '@goodvibes/engine/terminal-shell/cluster-remote-daemon-target';
import { callDaemonMethod } from '@goodvibes/engine/terminal-shell/raw-reply-route';
import { createDaemonVerbCaller } from '../runtime/client/operator-endpoint.ts';
import { withProviderServices, withSessionServices, type OneShotProviderServices, type OneShotSessionServices } from './one-shot-services.ts';
import {
  formatJsonOrText,
  openBrowser,
  probeTcp,
  readAuthPaths,
  runNonInteractiveAgent,
  withRuntimeServices,
  yesNo,
} from './management-utils.ts';

export interface ControlPlaneStatusResult {
  /** controlPlane.enabled: whether machines other than this one are served. */
  readonly enabled: unknown;
  /** daemon.enabled: the control plane serves this machine whenever the daemon runs. */
  readonly daemonEnabled: boolean;
  readonly hostMode: string;
  readonly configuredHost: string;
  readonly host: string;
  readonly port: number;
  readonly recognized: boolean;
  readonly posture: ReturnType<typeof classifyBindPosture>;
  /** undefined = NOT PROBED (unrecognized host mode), a tri-state, never coerced to false. */
  readonly reachable: boolean | undefined;
  readonly auth: ReturnType<typeof readAuthPaths>;
  readonly service: {
    readonly enabled: unknown;
    readonly autostart: unknown;
    readonly restartOnFailure: unknown;
  };
  readonly issues: readonly string[];
}

export async function buildControlPlaneStatusResult(runtime: CliCommandRuntime): Promise<ControlPlaneStatusResult> {
  const binding = resolveRuntimeEndpointBinding(runtime.configManager, 'controlPlane');
  const enabled = runtime.configManager.get('controlPlane.enabled');
  const daemonEnabled = resolveDaemonEnabled(runtime.configManager);
  // Never TCP-probe the fallback endpoint of an unrecognized hostMode, a
  // probe asserts a binding that does not exist. Not-probed is its own state
  // (undefined), NEVER coerced to a definite false: a daemon launched with
  // flag overrides can be serving healthily regardless of the stored mode.
  // Probed whether or not other machines are served: the daemon listens for this machine either way.
  const reachable = binding.recognized ? await probeTcp(binding.host, binding.port) : undefined;
  const auth = readAuthPaths(runtime);
  const service = {
    enabled: runtime.configManager.get('service.enabled'),
    autostart: runtime.configManager.get('service.autostart'),
    restartOnFailure: runtime.configManager.get('service.restartOnFailure'),
  };
  const issues: string[] = [];
  if (!binding.recognized)
    issues.push(
      `controlPlane.hostMode '${binding.hostMode}' is not a recognized mode (local|network|custom); the daemon does not start until it is corrected.`,
    );
  if (daemonEnabled && binding.recognized && !reachable)
    issues.push(`The daemon is on but its control plane is not reachable on ${binding.host}:${binding.port}.`);
  if (enabled === true && service.enabled !== true) issues.push('Other machines are served (controlPlane.enabled) but service mode is off.');
  if (enabled === true && service.autostart !== true) issues.push('Other machines are served (controlPlane.enabled) but service autostart is off.');
  if (enabled === true && service.restartOnFailure !== true) issues.push('Other machines are served (controlPlane.enabled) but service restart-on-failure is off.');
  if (isNetworkFacing(enabled, binding) && !auth.userStorePresent)
    issues.push('Network-facing control plane has no local auth user store.');
  if (isNetworkFacing(enabled, binding) && auth.bootstrapCredentialPresent)
    issues.push('Network-facing control plane still has a bootstrap credential file.');
  return {
    enabled,
    daemonEnabled,
    ...binding,
    posture: classifyBindPosture(binding),
    reachable,
    auth,
    service,
    issues,
  };
}

export function formatControlPlaneStatus(runtime: CliCommandRuntime, value: ControlPlaneStatusResult): string {
  return formatJsonOrText(runtime.cli)(
    value,
    [
      'GoodVibes control-plane status',
      `  serves this machine: ${yesNo(value.daemonEnabled)}`,
      `  serves other machines: ${yesNo(value.enabled)} (controlPlane.enabled)`,
      `  bind: ${formatRuntimeEndpointBinding(value)}`,
      `  bind posture: ${value.recognized ? value.posture.label : 'unknown (unrecognized host mode)'}`,
      `  reachable: ${value.reachable === undefined ? 'not probed (unrecognized host mode)' : yesNo(value.reachable)}`,
      `  service: enabled=${yesNo(value.service.enabled)} autostart=${yesNo(value.service.autostart)} restartOnFailure=${yesNo(value.service.restartOnFailure)}`,
      `  local auth users: ${value.auth.userStorePresent ? 'present' : 'missing'}`,
      `  bootstrap credential: ${value.auth.bootstrapCredentialPresent ? 'present' : 'missing'}`,
      `  operator tokens: ${value.auth.operatorTokenPresent ? 'present' : 'missing'}`,
      value.issues.length === 0 ? '  readiness: ready' : '  readiness: needs attention',
      ...value.issues.map((issue) => `    - ${issue}`),
    ].join('\n'),
  );
}

export async function renderControlPlaneStatus(runtime: CliCommandRuntime): Promise<string> {
  return formatControlPlaneStatus(runtime, await buildControlPlaneStatusResult(runtime));
}

interface PairingHandoffCreateResult {
  readonly token: { readonly id: string; readonly name: string; readonly token: string };
  readonly offers: readonly { readonly kind: PairingHandoffOfferKind }[];
  readonly fragment: string;
  readonly deepLink?: string | undefined;
  /** The honest TLS/capability posture of the origin the QR points at (platform-computed). */
  readonly posture?: import('@goodvibes/engine/platform/platform/pairing').OriginPosture | undefined;
}

/** The code a daemon refusal carries, when it carries one. */
function refusalCode(error: unknown): string | undefined {
  const record = error as { readonly code?: unknown; readonly body?: { readonly code?: unknown } } | null;
  const code = record?.code ?? record?.body?.code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Before any token is minted: the daemon's own answer about the address a
 * code would carry (`pairing.posture.get`, which reads and mints nothing)
 * says whether a phone could open it. `phone` when it could (or the daemon
 * gave no answer: the mint then reports that itself); `thisMachine` when only
 * a browser on the daemon's machine could, with the lines that say so and the
 * one command that lets a phone reach it; `none` when there is no web UI, or
 * the daemon serves only its own machine and that is not this one.
 */
async function pairingReadiness(
  daemonVerbs: DaemonVerbCaller,
  pairCommand: string,
): Promise<
  | { readonly kind: 'phone' }
  | { readonly kind: 'thisMachine'; readonly lines: readonly string[]; readonly servable?: true }
  | { readonly kind: 'none'; readonly lines: readonly string[]; readonly error: string; readonly next: string; readonly servable?: true }
> {
  let posture: OriginPosture;
  try {
    posture = (await daemonVerbs.invoke<{ readonly posture: OriginPosture }>('pairing.posture.get', {})).posture;
  } catch (error) {
    if (refusalCode(error) === 'ORIGIN_UNKNOWN') {
      return {
        kind: 'none',
        lines: pairingNoWebUiLines(pairCommand),
        error: 'No pairing code was made: the daemon serves no web UI, so a code would open nothing.',
        next: `goodvibes-daemon webui enable --lan, then ${pairCommand}.`,
      };
    }
    return { kind: 'phone' };
  }
  // The daemon decides from its own settings. A daemon on another machine that
  // serves only its own machine gives nothing a browser here could open.
  const reach = posture.reach;
  if (reach !== undefined && !reach.otherDevices) {
    // Serving the daemon's web UI to its network would let a phone open it (`servable`).
    return daemonVerbs.probe().thisMachine === false
      ? {
          kind: 'none',
          lines: pairingUnreachableLines(posture.origin, reach, pairCommand),
          error: `No pairing code was made: a phone could not open it yet${reach.reason ? ` (${reach.reason})` : ''}.`,
          next: `On the host: ${reach.fix ?? 'make the web UI reachable from your network'}, then ${pairCommand}.`,
          servable: true,
        }
      : { kind: 'thisMachine', lines: pairingThisMachineLines(posture.origin, reach, pairCommand), servable: true };
  }
  return { kind: 'phone' };
}

function parsePairingNameArg(
  cli: CliCommandRuntime['cli'],
): { readonly ok: true; readonly name: string | undefined } | { readonly ok: false } {
  if ((cli.literalArgs?.length ?? 0) > 0) return { ok: false };
  const optionArgs = optionArgsOf(cli);
  let name: string | undefined;
  for (let index = 0; index < optionArgs.length; index += 1) {
    const token = optionArgs[index]!;
    if (token === '--name') {
      if (name !== undefined) return { ok: false };
      const next = optionArgs[index + 1];
      if (next === undefined || next.startsWith('--') || next.trim().length === 0) return { ok: false };
      name = next;
      index += 1;
      continue;
    }
    if (token.startsWith('--name=')) {
      if (name !== undefined) return { ok: false };
      const value = token.slice('--name='.length);
      if (value.trim().length === 0) return { ok: false };
      name = value;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, name };
}

function createExplicitTargetDaemonVerbCaller(
  target: RemoteDaemonTarget,
  configManager: CliCommandRuntime['configManager'],
): DaemonVerbCaller {
  const fetchImpl = createNetworkFetch(globalThis.fetch, configManager);
  return {
    probe: () => ({ available: true, thisMachine: target.isLocal }),
    invoke: async <T,>(methodId: string, input?: unknown): Promise<T> => {
      const readOnly = methodId === 'pairing.posture.get' || methodId === 'tailscale.get';
      const outcome = await callDaemonMethod<T>(
        target,
        methodId,
        { input: input ?? {}, ...(readOnly ? { readOnly: true } : {}) },
        fetchImpl,
      );
      if (outcome.ok) return outcome.data;
      const err = new Error(outcome.fix ? `${outcome.error}\n  ${outcome.fix}` : outcome.error) as Error & { code?: string };
      err.code = outcome.daemonCode ?? outcome.code;
      throw err;
    },
  };
}

export async function renderPairing(runtime: CliCommandRuntime): Promise<{ readonly output: string; readonly exitCode: number }> {
  const parsedName = parsePairingNameArg(runtime.cli);
  if (!parsedName.ok) {
    return cliCommandRefusal(runtime.cli, 'usage', `Usage: ${runtime.cli.binary} pair [--name <device name>]`);
  }
  const json = runtime.cli.flags.outputFormat === 'json';
  // The daemon mints the token; this process only asks it and prints the answer,
  // so no runtime of the folder the command was typed in is built.
  const hasExplicitEndpoint = runtime.cli.flags.hostname !== undefined || runtime.cli.flags.port !== undefined;
  let daemonVerbs: DaemonVerbCaller;
  if (hasExplicitEndpoint) {
    const resolved = resolveRemoteDaemonTarget({
      flags: {
        ...(runtime.cli.flags.hostname !== undefined ? { host: runtime.cli.flags.hostname } : {}),
        ...(runtime.cli.flags.port !== undefined ? { port: runtime.cli.flags.port } : {}),
      },
      configManager: runtime.configManager,
      daemonHomeDir: resolveGoodVibesDaemonHome(runtime.homeDirectory),
      homeDirectory: runtime.homeDirectory,
    });
    if (!resolved.ok) {
      const exitCode = resolved.code === 'invalid-host' || resolved.code === 'invalid-port' ? 2 : 1;
      return {
        output: json
          ? JSON.stringify({
              ok: false,
              kind: exitCode === 2 ? 'usage' : 'pairing_failed',
              code: resolved.code,
              error: resolved.error,
              next: resolved.fix,
            }, null, 2)
          : `${resolved.error}\n  ${resolved.fix}`,
        exitCode,
      };
    }
    daemonVerbs = createExplicitTargetDaemonVerbCaller(resolved.target, runtime.configManager);
  } else {
    daemonVerbs = createDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory });
  }
  // A code a phone could not open is never made for a phone: the daemon says
  // first whether another device can reach the address it would carry. When
  // only this machine can, the code is made for a browser on this machine,
  // said so, with no QR.
  const asked = await pairingReadiness(daemonVerbs, 'goodvibes pair');
  // Phones cannot reach the daemon yet: the one real question, asked in place (opening on No); on yes the
  // daemon serves its web UI to the network and the code is made in the same request.
  const serveToNetwork = asked.kind !== 'phone' && asked.servable === true
    && !runtime.cli.flags.nonInteractive && !json && process.stdin.isTTY === true
    && await askYesNoOnTerminal(SERVE_TO_NETWORK_QUESTION);
  const readiness = serveToNetwork ? { kind: 'phone' as const } : asked;
  if (readiness.kind === 'none') {
    return {
      output: json
        ? JSON.stringify({ ok: false, kind: 'pairing_failed', error: readiness.error, next: readiness.next }, null, 2)
        : readiness.lines.join('\n'),
      exitCode: 1,
    };
  }
  const forThisMachine = readiness.kind === 'thisMachine';
  let output: string;
  try {
    output = await (async (): Promise<string> => {
    // The web origin derived live from the settings (a user-set web.publicBaseUrl
    // wins), so the printed link and the daemon's own handoff origin agree. The
    // verb re-derives the same origin and returns its honest posture. A wildcard
    // bind waits once for the host probes (Tailscale name, a `.local` name that resolves here).
    const targetIsThisMachine = daemonVerbs.probe().thisMachine !== false;
    const hostInputs = targetIsThisMachine && pairingOriginUsesStableHost(runtime.configManager) ? await refreshStableHostInputs() : undefined;
    const webOrigin = targetIsThisMachine ? resolvePairingWebOrigin(runtime.configManager, hostInputs ? () => hostInputs : undefined) : undefined;
    const name = parsedName.name ?? defaultPairingTokenName();
    // Mint through the canonical hand-off verb ON THE DAEMON: the deep link
    // pairs a device to the daemon-hosted web app, and the offer set (push,
    // relay, passkey) is the daemon's to filter to what it can satisfy. The
    // local `services.gatewayMethods` catalog only forwards invokable
    // built-ins (runtime/gateway-daemon-forward.ts); the daemon verb caller is
    // the direct route for this one and refuses honestly when no daemon is reachable.
    const result = await daemonVerbs.invoke<PairingHandoffCreateResult>('pairing.handoff.create', {
      name,
      offers: [...PAIRING_HANDOFF_OFFER_KINDS],
      ...(forThisMachine ? { forThisMachine: true } : {}),
      ...(serveToNetwork ? { serveToNetwork: true } : {}),
    });
    const link = result.deepLink ?? result.fragment;
    if (json) {
      return JSON.stringify({
        ok: true,
        link,
        tokenName: result.token.name,
        tokenId: result.token.id,
        forThisMachine,
      }, null, 2);
    }
    const offerKinds = result.offers.map((o) => o.kind);
    // What is done and what is next, as one list; the code and its details follow.
    const lines: string[] = readiness.kind === 'thisMachine'
      ? [
        ...readiness.lines,
        '',
        `  ${link}`,
        `  Sign-in code: ${result.token.token}  (to paste on the web UI's sign-in page, under Other ways to sign in)`,
      ]
      : [
        'Pair a phone',
        ...pairingReadySteps(result.posture?.origin ?? webOrigin?.origin ?? link, offerKinds),
        '',
        renderQrToString(generateQrMatrix(link)),
        '',
        `  ${link}`,
      ];
    lines.push(`  Token name: ${result.token.name}  (rename or revoke it later on the Paired tab of Devices and network, in the terminal app or the web UI)`);
    // A device that cannot resolve the name in the link (no mDNS, not on the
    // tailnet) can still use the routable address with the same one-time token.
    if (webOrigin?.alternateOrigin && link.startsWith(`${webOrigin.origin}/`)) {
      lines.push('', 'If the link does not open on the device, use the address instead:', `  ${webOrigin.alternateOrigin}${link.slice(webOrigin.origin.length)}`);
    }
    if (offerKinds.length > 0) {
      lines.push(
        '',
        'Offers carried in this pairing (each declinable in the web app):',
        ...formatPairingOffers(offerKinds),
      );
    }
    // The labeled browser-capability list and the one honest LAN line both render
    // from the platform posture the verb returned, never a locally-authored string.
    const capabilities = formatPostureCapabilities(result.posture);
    if (capabilities.length > 0) lines.push('', 'This device will get:', ...capabilities);
    const notice = pairingPostureNotice(result.posture);
    if (notice) lines.push('', notice);
    // Tailscale detection is read-only here (the interactive serve lives in the
    // pairing modal); when pairing over plain HTTP on a LAN, present the concrete
    // detected HTTPS options (Tailscale Serve, local certs, mkcert, or built-in).
    lines.push(...(await renderPairingHttpsLines(daemonVerbs, runtime.configManager, result.posture)));
    return lines.join('\n');
    })();
  } catch (error) {
    const message = summarizeError(error);
    return {
      output: json
        ? JSON.stringify({ ok: false, kind: 'pairing_failed', error: message }, null, 2)
        : message,
      exitCode: 1,
    };
  }
  // A stable web origin frozen above is a daemon setting: wait for the daemon's
  // answer before this process exits, and say if it refused.
  for (const refused of await runtime.configManager.settleDaemonWrites()) {
    process.stderr.write(`The daemon refused ${refused.key}; it was not changed: ${summarizeError(refused.error)}\n`);
  }
  return { output, exitCode: 0 };
}

interface TailscaleGetResult {
  readonly available: boolean;
  readonly loggedIn?: boolean | undefined;
  readonly magicDnsName?: string | undefined;
  readonly httpsUrl?: string | undefined;
  readonly detail: string;
}

/**
 * Read-only guided HTTPS & Tailscale detection for `goodvibes pair`:
 * - When pairing on plain HTTP over LAN (not a secure context), show detected
 *   HTTPS options (Tailscale Serve, existing local certs, mkcert, built-in HTTPS).
 * - Otherwise, if Tailscale is available with an HTTPS MagicDNS URL, note it quietly.
 */
async function renderPairingHttpsLines(
  daemonVerbs: DaemonVerbCaller,
  configManager: CliCommandRuntime['configManager'],
  posture?: OriginPosture,
): Promise<string[]> {
  let ts: TailscaleGetResult | undefined;
  try {
    ts = await daemonVerbs.invoke<TailscaleGetResult>('tailscale.get', {});
  } catch {
    ts = undefined;
  }
  if (posture && posture.scheme === 'http' && !posture.secureContext) {
    return [
      '',
      ...buildLanHttpsGuidanceLines({
        config: configManager,
        origin: posture.origin,
        indent: '',
        ...(ts ? {
          tailscaleState: {
            available: ts.available,
            loggedIn: ts.loggedIn ?? Boolean(ts.httpsUrl),
            ...(ts.magicDnsName ? { magicDnsName: ts.magicDnsName } : {}),
            ...(ts.httpsUrl ? { httpsUrl: ts.httpsUrl } : {}),
            detail: ts.detail,
          },
        } : { probeTailscale: false }),
      }),
    ];
  }
  if (!ts?.available) return [];
  if (ts.httpsUrl) return ['', `Encrypted access (Tailscale): ${ts.httpsUrl}`];
  return ['', 'Tailscale detected: run it as a serve target for encrypted https access (see the pairing modal).'];
}

export async function renderRemote(runtime: CliCommandRuntime, label: 'remote' | 'bridge'): Promise<{ readonly output: string; readonly exitCode: number }> {
  const optionArgs = optionArgsOf(runtime.cli);
  const literalArgs = runtime.cli.literalArgs ?? [];
  const usage = label === 'remote' ? 'Usage: goodvibes remote [discover] [--json]' : 'Usage: goodvibes bridge [--json]';
  if (label === 'bridge') {
    if (optionArgs.length > 0 || literalArgs.length > 0) {
      return cliCommandRefusal(runtime.cli, 'usage', usage);
    }
  } else {
    const isBare = optionArgs.length === 0 && literalArgs.length === 0;
    const isDiscover = optionArgs.length === 1 && literalArgs.length === 0 && optionArgs[0]?.toLowerCase() === 'discover';
    if (!isBare && !isDiscover) {
      return cliCommandRefusal(runtime.cli, 'usage', usage);
    }
  }
  const daemonVerbs = createDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory });
  if (label === 'remote' && optionArgs[0]?.toLowerCase() === 'discover') {
    const tailscaleStatusJson = readLocalTailscaleStatusJson();
    const daemonSources = await collectDaemonRemoteDiscoverySources(daemonVerbs);
    const nodes = discoverRemoteNodes({
      ...(tailscaleStatusJson ? { tailscaleStatusJson } : {}),
      ...daemonSources,
    });
    return {
      output: formatJsonOrText(runtime.cli)(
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
      ),
      exitCode: 0,
    };
  }
  const daemonSources = await collectDaemonRemoteDiscoverySources(daemonVerbs);
  const output = await withRuntimeServices(runtime, (services) => {
    const pools = services.remoteRunnerRegistry.listPools?.() ?? [];
    const contracts = services.remoteRunnerRegistry.listContracts();
    const artifacts = services.remoteRunnerRegistry.listArtifacts();
    const tailscaleStatusJson = readLocalTailscaleStatusJson();
    const discoveredNodes = discoverRemoteNodes({
      ...(tailscaleStatusJson ? { tailscaleStatusJson } : {}),
      ...daemonSources,
    });
    const value = {
      pools: pools.length,
      contracts: contracts.length,
      artifacts: artifacts.length,
      discoveredNodes: discoveredNodes.length,
      remoteFetchPrivateHosts: runtime.configManager.get('network.remoteFetch.allowPrivateHosts'),
    };
    return formatJsonOrText(runtime.cli)(
      value,
      [
        `GoodVibes ${label} status`,
        `  runner pools: ${value.pools}`,
        `  contracts: ${value.contracts}`,
        `  review artifacts: ${value.artifacts}`,
        `  discovered SSH/Tailscale/cluster nodes: ${value.discoveredNodes}`,
        `  private-host remote fetch: ${yesNo(value.remoteFetchPrivateHosts)}`,
      ].join('\n'),
    );
  }, { modelData: 'skip' });
  return { output, exitCode: 0 };
}

/**
 * `goodvibes web [--open]`: where the web UI is served, from the engine's one
 * owner of that address. The daemon serves the bundle on its control-plane
 * listener; `web.host`/`web.port` describe only a web UI it does not serve
 * (the development server), and `--hostname`/`--port` name such an endpoint
 * for this one command.
 */
export function renderWeb(runtime: CliCommandRuntime): string {
  const config = runtime.configManager;
  const binding = resolveRuntimeEndpointBinding(config, 'web');
  const hasEndpointOverride = runtime.cli.flags.hostname !== undefined || runtime.cli.flags.port !== undefined;
  // The engine's stable-host rule, the same one the daemon and pairing print.
  const served = hasEndpointOverride
    ? { origin: formatHttpOrigin(stableUrlHostForBindHost(binding.host).host, binding.port) }
    : resolveWebUiOrigin(config);
  const forLinks = hasEndpointOverride ? null : resolvePairingWebOrigin(config);
  const publicUrl = forLinks?.fromPublicBaseUrl && forLinks.origin !== served?.origin ? forLinks.origin : undefined;
  const servedByDaemon = !hasEndpointOverride && config.get('controlPlane.webui.serve') === true;
  const value = {
    enabled: config.get('web.enabled'),
    servedByDaemon,
    ...binding,
    url: served?.origin ?? null,
    ...(publicUrl !== undefined ? { publicUrl } : {}),
  };
  const notServed = 'none: no web UI is served; serve the bundle with goodvibes-daemon webui enable --bundle-dir <dir>';
  return formatJsonOrText(runtime.cli)(
    value,
    [
      'GoodVibes web',
      `  enabled: ${yesNo(value.enabled)}`,
      `  served by: ${servedByDaemon ? 'the daemon, on its control-plane listener' : value.url === null ? 'nothing' : 'a web UI the daemon does not serve'}`,
      `  url: ${value.url ?? notServed}`,
      ...(publicUrl !== undefined ? [`  public url (links for other devices): ${publicUrl}`] : []),
      `  development endpoint (web.host/web.port): ${formatRuntimeEndpointBinding(binding)}`,
      ...(runtime.cli.flags.open ? [`  open: ${value.url === null ? 'nothing to open' : openBrowser(value.url)}`] : []),
    ].join('\n'),
  );
}

export const { renderSubscriptions } = createCliSubscriptionView<CliCommandRuntime, OneShotProviderServices>(
  (runtime, fn) => withProviderServices(runtime, fn, { modelData: 'skip' }), {
  inline: true,
  manualOnly: false,
  binary: () => 'goodvibes',
  source: (source) => source,
  time: (timestamp) => new Date(timestamp).toISOString(),
});

export const { runSecrets } = createCliSecretsCommand<CliCommandRuntime>({
  createSecrets: (runtime) => createRuntimeSecretsManager({
    projectRoot: runtime.workingDirectory, globalHome: runtime.homeDirectory, surfaceRoot: GOODVIBES_TUI_SURFACE_ROOT,
    configManager: runtime.configManager, daemonHome: resolveGoodVibesDaemonHome(runtime.homeDirectory),
  }),
  binary: () => 'goodvibes',
  inline: true,
  writeScope: (_key, requested) => requested,
  deleteScope: (_key, requested) => requested,
  relocation: () => [],
});
export const { handleSessions, handleTasks } = createCliWorkspaceCommands<CliCommandRuntime, OneShotSessionServices>(withSessionServices, {
  binary: () => 'goodvibes',
  inline: true,
  time: (timestamp) => new Date(timestamp).toISOString(),
  allowSubmit: true,
  verbs: (runtime) => createDaemonVerbCaller({ configManager: runtime.configManager, homeDirectory: runtime.homeDirectory }),
  async submit(runtime, rest) {
    const prompt = rest.join(' ').trim();
    if (!prompt) return cliCommandRefusal(runtime.cli, 'usage', 'Usage: goodvibes tasks submit <prompt>');
    const runCli = {
      ...runtime.cli,
      command: 'run' as const,
      flags: { ...runtime.cli.flags, prompt },
      positionals: [prompt],
    };
    const code = await runNonInteractiveAgent({ ...runtime, cli: runCli });
    // The run printed its own outcome; never append plain text after structured stdout (`json` / `stream-json`).
    const structured = runCli.flags.outputFormat === 'json' || runCli.flags.outputFormat === 'stream-json';
    return { output: code === 0 || structured ? '' : `Task submit failed with exit code ${code}`, exitCode: code };
  },
});
