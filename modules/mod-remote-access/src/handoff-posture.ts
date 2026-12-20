import { existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { ensurePrivateSafeTmpCwd, isRestrictedHost, runContained } from '@goodvibes/sandbox';

/**
 * Multi-offer `#pair=` Handoff, Origin/TLS Posture Classification, Stable Host Resolution,
 * Read-Only Tailscale Detection, and Guided HTTPS Detection lifted from
 * v3 `platform/pairing/{origin-posture,stable-host,pairing-handoff}.ts` &
 * `platform/remote-access/{guided-https,tailscale}.ts`.
 */

export type HandoffOfferKind = 'notifications' | 'relay' | 'passkey';

export type OriginPostureKind =
  | 'loopback'
  | 'lan-http'
  | 'lan-https'
  | 'tailscale'
  | 'cloudflare'
  | 'relay'
  | 'public-https'
  | 'public-http'
  | 'invalid';

export type BrowserGatedCapability = 'service-worker' | 'push' | 'microphone' | 'passkey';

export const BROWSER_GATED_CAPABILITIES: readonly BrowserGatedCapability[] = [
  'service-worker',
  'push',
  'microphone',
  'passkey',
];

export const HTTPS_UNLOCKED_FEATURES: readonly string[] = [
  'PWA install',
  'Web Push',
  'WebAuthn passkeys',
  'camera',
  'microphone',
];

export const LAN_PLAIN_HTTP_NOTICE =
  'Connection is unencrypted on your LAN. Everything works except browser-gated features; Tailscale gives encrypted access with the full app.';

export const TAILNET_PLAIN_HTTP_NOTICE =
  'Connection is encrypted by Tailscale. Everything works except browser-gated features, which need https: serve this machine over Tailscale https to get them.';

export const LAN_HTTPS_NOTICE =
  'This https address uses a local certificate: install and trust it once on each phone before using browser-gated features.';

export const PUBLIC_PLAIN_HTTP_NOTICE =
  'Connection is unencrypted over plain HTTP on a public address. Switch to HTTPS (or E2EE Relay / Tailscale Serve) to protect traffic and unlock browser-gated features.';

export const PLAIN_HTTP_FALLBACK_NOTE =
  'Plain HTTP fallback keeps working on your LAN for chat, sessions, tasks, and approvals, while HTTPS unlocks PWA install, Web Push, WebAuthn passkeys, camera, and microphone.';

export const PAIRING_REACH_FIX =
  'Start the daemon on a reachable interface (`goodvibes daemon --hostname 0.0.0.0 --port 4878`), then run `goodvibes pair` (or enable E2EE Relay via `goodvibes remote`).';

export interface OriginCapability {
  readonly capability: BrowserGatedCapability;
  readonly available: boolean;
  readonly reason?: string | undefined;
}

export interface PairingReach {
  readonly otherDevices: boolean;
  readonly reason?: string | undefined;
  readonly fix?: string | undefined;
}

export interface PairingHandoffPayload {
  readonly code: string;
  readonly handoffUrl: string;
  readonly offers: readonly HandoffOfferKind[];
  readonly vapidPublicKey?: string | undefined;
  readonly relayPairing?: string | undefined;
  readonly posture?: OriginPostureReport | undefined;
  readonly qr?: { readonly url: string; readonly svg: string; readonly ascii: string } | undefined;
  readonly expiresAt: number;
}

export interface OriginPostureReport {
  readonly origin: string;
  readonly posture: OriginPostureKind;
  readonly scheme: 'http' | 'https' | 'wss' | 'ws' | 'other';
  readonly isHttps: boolean;
  readonly isLoopbackOnly: boolean;
  readonly privateNetwork: boolean;
  readonly secureContext: boolean;
  readonly reachableFromPhone: boolean;
  readonly webPushCapable: boolean;
  readonly passkeyCapable: boolean;
  readonly capabilities: readonly OriginCapability[];
  readonly notice?: string | undefined;
  readonly reach?: PairingReach | undefined;
  readonly warnings: readonly string[];
}

export interface GuidedHttpsOption {
  readonly kind: 'tailscale' | 'mkcert' | 'local-cert' | 'built-in';
  readonly available: boolean;
  readonly summary: string;
  readonly steps: readonly string[];
}

export interface TailscaleCommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly errorCode?: string | undefined;
}

export interface TailscaleCommandRunner {
  runAsync(command: string, args: readonly string[]): Promise<TailscaleCommandResult>;
}

export interface TailscaleDetection {
  readonly installed: boolean;
  readonly running: boolean;
  readonly loggedIn: boolean;
  readonly magicDnsName?: string | undefined;
  readonly tailscaleIps: readonly string[];
  readonly httpsUrl?: string | undefined;
  readonly serveCommand?: string | undefined;
  readonly detail: string;
}

export interface GuidedHttpsInspection {
  readonly port: number;
  readonly recommendedKind: 'tailscale' | 'local-cert' | 'mkcert' | 'built-in';
  readonly tailscale: TailscaleDetection;
  readonly localCert: {
    readonly configured: boolean;
    readonly exists: boolean;
    readonly certFile?: string | undefined;
    readonly keyFile?: string | undefined;
  };
  readonly mkcert: {
    readonly available: boolean;
    readonly binaryPath?: string | undefined;
    readonly host: string;
    readonly certFile: string;
    readonly keyFile: string;
    readonly generateCommand: string;
  };
  readonly builtInCommand: string;
  readonly unlocks: readonly string[];
  readonly plainHttpNote: string;
  readonly checklist: readonly string[];
}

export type StableHostKind =
  | 'tailscale-magicdns'
  | 'mdns-local'
  | 'gateway-interface'
  | 'first-interface'
  | 'loopback';

export interface StableHostInputs {
  readonly hostname: string;
  readonly gatewayInterfaceIp?: string | undefined;
  readonly firstNonInternalIp?: string | undefined;
  readonly tailscale?: { readonly up: boolean; readonly magicDnsName?: string | undefined } | undefined;
  readonly mdnsResolvesToThisHost?: boolean | undefined;
}

export interface ResolvedStableHost {
  readonly host: string;
  readonly kind: StableHostKind;
  readonly stable: boolean;
  readonly alternateHost?: string | undefined;
}

const TRUSTWORTHY_LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0:0:0:0:0:0:0:1']);
const BIND_ALL_HOSTS = new Set(['0.0.0.0', '::', '0:0:0:0:0:0:0:0']);
const IPV4_LOOPBACK_RE = /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function normalizeGuidedHttpsPort(rawPort: number | undefined): number {
  if (typeof rawPort !== 'number' || !Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    return 4878;
  }
  return rawPort;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function stripTrailingDot(name: string): string {
  return name.replace(/\.+$/, '');
}

function hasSubdomainSuffix(host: string, suffix: string): boolean {
  return host.length > suffix.length && !host.startsWith('.') && !host.includes('..') && host.endsWith(suffix);
}

function isIpv4MappedPrefix(prefix: string): boolean {
  if (!prefix.endsWith(':')) return false;
  const body = prefix.slice(0, -1);
  if (body === ':') return true;
  if (body.includes('::')) {
    if (body.endsWith(':')) return false;
    if (body.startsWith(':') && !body.startsWith('::')) return false;
    if (body.indexOf('::') !== body.lastIndexOf('::')) return false;
    const [left = '', right = ''] = body.split('::');
    const leftGroups = left.length > 0 ? left.split(':') : [];
    const rightGroups = right.length > 0 ? right.split(':') : [];
    const groups = [...leftGroups, ...rightGroups];
    return groups.length >= 1 && groups.length <= 4 && groups.every((g) => /^0{1,4}$/.test(g));
  }
  if (body.startsWith(':')) return false;
  if (body.endsWith(':')) {
    const rest = body.slice(0, -1);
    const groups = rest.split(':');
    return groups.length >= 1 && groups.length <= 4 && groups.every((g) => /^0{1,4}$/.test(g));
  }
  const groups = body.split(':');
  return groups.length === 5 && groups.every((g) => /^0{1,4}$/.test(g));
}

function extractIpv4MappedIpv6(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const clean = host.split('%')[0] ?? host;
  const ffffIdx = clean.lastIndexOf('ffff:');
  if (ffffIdx < 2) return null;
  const prefix = clean.slice(0, ffffIdx);
  if (!isIpv4MappedPrefix(prefix)) return null;
  const tail = clean.slice(ffffIdx + 5);
  const v4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
  if (v4Match) {
    const octets = v4Match.slice(1).map((s) => Number.parseInt(s, 10));
    if (octets.every((n) => n >= 0 && n <= 255)) {
      return octets.join('.');
    }
    return null;
  }
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1]!, 16);
    const lo = Number.parseInt(hexMatch[2]!, 16);
    return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isBindAllHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (BIND_ALL_HOSTS.has(host)) return true;
  const mappedV4 = extractIpv4MappedIpv6(host);
  return mappedV4 === '0.0.0.0';
}

/** True for IPv4-mapped IPv6 loopback addresses (`::ffff:127.x.x.x` / `::ffff:7fxx:xxxx`). */
export function isIpv4MappedLoopbackHostname(rawHost: string): boolean {
  const mappedV4 = extractIpv4MappedIpv6(rawHost);
  return mappedV4 !== null && IPV4_LOOPBACK_RE.test(mappedV4);
}

/** True only for browser-trustworthy loopback hostnames (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`). Never matches `0.0.0.0`, `::`, or IPv4-mapped IPv6. */
export function isLoopbackHostname(rawHost: string): boolean {
  const host = stripTrailingDot(rawHost.trim().toLowerCase().replace(/^\[|\]$/g, ''));
  return TRUSTWORTHY_LOOPBACK_HOSTS.has(host) || hasSubdomainSuffix(host, '.localhost') || IPV4_LOOPBACK_RE.test(host);
}

export function isTailnetHostname(rawHost: string): boolean {
  const host = stripTrailingDot(rawHost.trim().toLowerCase());
  if (hasSubdomainSuffix(host, '.ts.net')) return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const b = Number.parseInt(m[1]!, 10);
    const c = Number.parseInt(m[2]!, 10);
    const d = Number.parseInt(m[3]!, 10);
    return b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255;
  }
  return false;
}

export function isCloudflareTunnelHostname(rawHost: string): boolean {
  const host = stripTrailingDot(rawHost.trim().toLowerCase());
  return hasSubdomainSuffix(host, '.trycloudflare.com') || hasSubdomainSuffix(host, '.cfargotunnel.com');
}

export function evaluatePairingReach(
  origin: string,
  settings?: { readonly servesOtherMachines?: boolean | undefined; readonly publicBaseUrl?: string | undefined },
): PairingReach {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return {
      otherDevices: false,
      reason: `The web address (${origin}) is not a valid URL, so another device cannot open it.`,
      fix: 'Set a valid reachable base URL or enable E2EE Relay.',
    };
  }
  if (
    parsed.protocol !== 'http:'
    && parsed.protocol !== 'https:'
    && parsed.protocol !== 'ws:'
    && parsed.protocol !== 'wss:'
  ) {
    return {
      otherDevices: false,
      reason: `Unsupported URL scheme (${parsed.protocol}); another device cannot open it.`,
      fix: 'Set a valid http(s):// reachable base URL or enable E2EE Relay.',
    };
  }
  if (
    isLoopbackHostname(parsed.hostname)
    || isIpv4MappedLoopbackHostname(parsed.hostname)
    || isBindAllHostname(parsed.hostname)
  ) {
    return {
      otherDevices: false,
      reason: `${parsed.origin} is this machine's loopback or unspecified bind address, which another device cannot open directly.`,
      fix: PAIRING_REACH_FIX,
    };
  }
  let declared = '';
  try {
    declared = settings?.publicBaseUrl ? new URL(settings.publicBaseUrl).origin : '';
  } catch {
    declared = '';
  }
  if (declared && declared === parsed.origin) return { otherDevices: true };
  if (settings?.servesOtherMachines === false) {
    return {
      otherDevices: false,
      reason: `Daemon is bound to ${parsed.origin} but serving other machines is disabled.`,
      fix: PAIRING_REACH_FIX,
    };
  }
  return { otherDevices: true };
}

const NEEDS_HTTPS_REASON =
  'Needs HTTPS: configure Tailscale Serve, Cloudflare Tunnel, mkcert, or a local TLS certificate.';

export function evaluateOriginPosture(
  rawOrigin: string,
  options?: {
    readonly viaRelay?: boolean | undefined;
    readonly servesOtherMachines?: boolean | undefined;
    readonly publicBaseUrl?: string | undefined;
  },
): OriginPostureReport {
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return {
      origin: rawOrigin,
      posture: 'invalid',
      scheme: 'other',
      isHttps: false,
      isLoopbackOnly: true,
      privateNetwork: false,
      secureContext: false,
      reachableFromPhone: false,
      webPushCapable: false,
      passkeyCapable: false,
      capabilities: BROWSER_GATED_CAPABILITIES.map((capability) => ({
        capability,
        available: false,
        reason: 'Origin is not a valid URL',
      })),
      warnings: ['Invalid origin URL'],
    };
  }

  const host = parsed.hostname.toLowerCase();
  const scheme: OriginPostureReport['scheme'] =
    parsed.protocol === 'https:' ? 'https'
    : parsed.protocol === 'http:' ? 'http'
    : parsed.protocol === 'wss:' ? 'wss'
    : parsed.protocol === 'ws:' ? 'ws'
    : 'other';

  if (scheme === 'other') {
    return {
      origin: rawOrigin,
      posture: 'invalid',
      scheme: 'other',
      isHttps: false,
      isLoopbackOnly: true,
      privateNetwork: false,
      secureContext: false,
      reachableFromPhone: false,
      webPushCapable: false,
      passkeyCapable: false,
      capabilities: BROWSER_GATED_CAPABILITIES.map((capability) => ({
        capability,
        available: false,
        reason: `Unsupported origin scheme "${parsed.protocol}"`,
      })),
      warnings: [`Unsupported origin scheme "${parsed.protocol}"`],
    };
  }

  const isHttps = scheme === 'https' || scheme === 'wss';
  const isTrustworthyLoopback = isLoopbackHostname(host);
  const isMappedLoopback = isIpv4MappedLoopbackHostname(host);
  const isBindAll = isBindAllHostname(host);
  const isLoopbackOnly = isTrustworthyLoopback || isMappedLoopback || isBindAll;
  const isTailnet = isTailnetHostname(host);
  const isCloudflare = isCloudflareTunnelHostname(host);
  const isRelay = options?.viaRelay === true || ((scheme === 'wss' || scheme === 'ws') && !isLoopbackOnly);
  const privateNetwork = isLoopbackOnly || isTailnet || isRestrictedHost(host);
  // Browsers only treat HTTPS or true loopback (localhost / 127.0.0.0/8 / ::1) as a Secure Context — never 0.0.0.0, ::, or IPv4-mapped IPv6
  const secureContext = isHttps || (scheme === 'http' && isTrustworthyLoopback);

  let posture: OriginPostureKind;
  if (isRelay) {
    posture = 'relay';
  } else if (isLoopbackOnly) {
    posture = 'loopback';
  } else if (isTailnet) {
    posture = 'tailscale';
  } else if (isCloudflare) {
    posture = 'cloudflare';
  } else if (privateNetwork) {
    posture = isHttps ? 'lan-https' : 'lan-http';
  } else if (isHttps) {
    posture = 'public-https';
  } else {
    posture = 'public-http';
  }

  const warnings: string[] = [];
  if (isLoopbackOnly && !isRelay) {
    warnings.push('PAIRING_CODE_UNREACHABLE: loopback-only origin cannot be opened directly from a phone; bind a LAN/Tailscale host or use E2EE Relay.');
  }
  if (!isHttps && !isLoopbackOnly) {
    warnings.push(
      privateNetwork
        ? 'Plain HTTP over LAN disables Service Workers, Web Push notifications, and WebAuthn passkeys on mobile browsers. Configure HTTPS (Tailscale Serve / mkcert / Cloudflare Tunnel).'
        : 'Plain HTTP over a public network is unencrypted and disables Service Workers, Web Push notifications, and WebAuthn passkeys on mobile browsers. Configure HTTPS or use E2EE Relay.',
    );
  }

  let notice: string | undefined;
  if (!isHttps && !isLoopbackOnly && !isRelay) {
    notice = isTailnet
      ? TAILNET_PLAIN_HTTP_NOTICE
      : privateNetwork
        ? LAN_PLAIN_HTTP_NOTICE
        : PUBLIC_PLAIN_HTTP_NOTICE;
  } else if (posture === 'lan-https') {
    notice = LAN_HTTPS_NOTICE;
  }

  const capabilities: OriginCapability[] = BROWSER_GATED_CAPABILITIES.map((capability) =>
    secureContext
      ? { capability, available: true }
      : { capability, available: false, reason: NEEDS_HTTPS_REASON },
  );

  const reach = evaluatePairingReach(parsed.origin, {
    servesOtherMachines: options?.servesOtherMachines,
    publicBaseUrl: options?.publicBaseUrl,
  });

  return {
    origin: parsed.origin,
    posture,
    scheme,
    isHttps,
    isLoopbackOnly,
    privateNetwork,
    secureContext,
    reachableFromPhone: !isLoopbackOnly && reach.otherDevices,
    webPushCapable: secureContext,
    passkeyCapable: secureContext,
    capabilities,
    ...(notice ? { notice } : {}),
    reach,
    warnings,
  };
}

/**
 * Validate a web pairing/handoff baseUrl: must parse as `http:` or `https:` with no embedded credentials.
 * Rejects `javascript:`, `file:`, `data:`, and credential-bearing URLs.
 */
export function validateHttpBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid baseUrl: "${trimmed}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`baseUrl must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in baseUrl');
  }
  if (parsed.search !== '' || parsed.hash !== '' || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Query strings and fragments are not allowed in baseUrl');
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function buildPairingHandoffUrl(params: {
  readonly baseUrl: string;
  readonly code: string;
  readonly offers: readonly HandoffOfferKind[];
}): string {
  const cleanBase = validateHttpBaseUrl(params.baseUrl).replace(/\/+$/, '');
  const hashParams = new URLSearchParams();
  hashParams.set('pair', params.code);
  if (params.offers.length > 0) {
    hashParams.set('offers', params.offers.join(','));
  }
  return `${cleanBase}/#${hashParams.toString()}`;
}

/** `<hostname>.local` from the first label of a hostname, or null when unusable. */
export function mdnsLocalName(host: string): string | null {
  const trimmed = host.trim();
  const label = trimmed.split('.')[0]?.trim();
  if (!label || label.toLowerCase() === 'localhost') return null;
  const clean = stripTrailingDot(trimmed);
  if (hasSubdomainSuffix(clean.toLowerCase(), '.local')) return clean;
  return `${label}.local`;
}

/**
 * Resolve the most stable reachable host from injected inputs (pure, zero I/O; lifted from v3 `stable-host.ts`):
 * 1. Tailscale MagicDNS name (when up)
 * 2. mDNS `<hostname>.local` (when verified to resolve to this host)
 * 3. Default-route gateway interface IPv4
 * 4. First non-internal interface IPv4
 * 5. Loopback (`127.0.0.1`)
 */
export function resolveStableHost(inputs: StableHostInputs): ResolvedStableHost {
  const gateway = inputs.gatewayInterfaceIp?.trim();
  const first = inputs.firstNonInternalIp?.trim();
  const routable = gateway || first;
  const alternate = routable ? { alternateHost: routable } : {};

  const magic = inputs.tailscale?.up ? inputs.tailscale.magicDnsName?.trim() : undefined;
  if (magic) {
    return { host: stripTrailingDot(magic), kind: 'tailscale-magicdns', stable: true, ...alternate };
  }

  const local = inputs.mdnsResolvesToThisHost === true ? mdnsLocalName(inputs.hostname) : null;
  if (local) {
    return { host: local, kind: 'mdns-local', stable: true, ...alternate };
  }

  if (gateway) {
    return { host: gateway, kind: 'gateway-interface', stable: false };
  }
  if (first) {
    return { host: first, kind: 'first-interface', stable: false };
  }
  return { host: '127.0.0.1', kind: 'loopback', stable: false };
}

function defaultTailscaleRunner(getExtraSecrets?: () => readonly string[]): TailscaleCommandRunner {
  return {
    async runAsync(command, args) {
      try {
        const res = await runContained([command, ...args], {
          cwd: ensurePrivateSafeTmpCwd('goodvibes-remote-tailscale'),
          timeoutMs: 5_000,
          maxOutputBytes: 256 * 1024,
          boundary: 'host-allowed',
        });
        return {
          status: res.exitCode,
          stdout: res.stdout,
          stderr: res.stderr,
          ...(res.timedOut ? { errorCode: 'ETIMEDOUT' } : {}),
        };
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        return {
          status: null,
          stdout: '',
          stderr: redactLocalText(err instanceof Error ? err.message : String(err), getExtraSecrets?.()),
          ...(code ? { errorCode: code } : {}),
        };
      }
    },
  };
}

/**
 * Strictly read-only Tailscale detector lifted from v3 `remote-access/tailscale.ts`.
 * Routes default execution through `@goodvibes/sandbox`'s `runContained`; accepts an
 * injectable `runner` for deterministic zero-subprocess tests.
 */
export async function detectTailscale(options?: {
  readonly port?: number | undefined;
  readonly runner?: TailscaleCommandRunner | undefined;
  readonly whichFn?: ((bin: string) => string | null) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
}): Promise<TailscaleDetection> {
  const port = normalizeGuidedHttpsPort(options?.port);
  const extraSecrets = options?.getExtraSecrets?.();
  const redact = (s: string): string => redactLocalText(s, extraSecrets);
  const whichFn = options?.whichFn ?? ((b: string) => Bun.which(b));
  const bin = whichFn('tailscale');
  if (!bin && !options?.runner) {
    return {
      installed: false,
      running: false,
      loggedIn: false,
      tailscaleIps: [],
      detail: redact('Tailscale binary not found on PATH.'),
    };
  }
  const runner = options?.runner ?? defaultTailscaleRunner(options?.getExtraSecrets);
  let res: TailscaleCommandResult;
  try {
    res = await runner.runAsync(bin ?? 'tailscale', ['status', '--json']);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') {
      return {
        installed: false,
        running: false,
        loggedIn: false,
        tailscaleIps: [],
        detail: 'Tailscale binary not installed.',
      };
    }
    return {
      installed: true,
      running: false,
      loggedIn: false,
      tailscaleIps: [],
      detail: redact(err instanceof Error ? err.message : String(err)),
    };
  }
  if (res.errorCode === 'ENOENT') {
    return {
      installed: false,
      running: false,
      loggedIn: false,
      tailscaleIps: [],
      detail: 'Tailscale binary not installed.',
    };
  }
  if (res.status !== 0 || !res.stdout.trim()) {
    return {
      installed: true,
      running: false,
      loggedIn: false,
      tailscaleIps: [],
      detail: redact(
        res.stderr.trim() || `tailscale status exited with ${res.status ?? res.errorCode ?? 'error'}`,
      ),
    };
  }
  try {
    const parsed = JSON.parse(res.stdout) as {
      BackendState?: unknown;
      Self?: { DNSName?: unknown; TailscaleIPs?: unknown };
    };
    const backendState = typeof parsed.BackendState === 'string' ? parsed.BackendState : '';
    const running = backendState === 'Running';
    const rawDns = typeof parsed.Self?.DNSName === 'string' ? stripTrailingDot(parsed.Self.DNSName.trim()) : '';
    const ips = Array.isArray(parsed.Self?.TailscaleIPs)
      ? parsed.Self.TailscaleIPs.filter((x): x is string => typeof x === 'string')
      : [];
    const loggedIn = running && (rawDns.length > 0 || ips.length > 0);
    const safeDns = rawDns ? redact(rawDns) : '';
    const safeIps = ips.map((ip) => redact(ip));
    const httpsUrl = loggedIn && safeDns ? redact(`https://${safeDns}`) : undefined;
    const serveCommand = redact(`tailscale serve --bg http://127.0.0.1:${port}`);
    return {
      installed: true,
      running,
      loggedIn,
      ...(safeDns ? { magicDnsName: safeDns } : {}),
      tailscaleIps: safeIps,
      ...(httpsUrl ? { httpsUrl } : {}),
      serveCommand,
      detail: redact(
        loggedIn
          ? `Tailscale running${safeDns ? ` (${safeDns})` : ''}.`
          : `Tailscale backend state: ${backendState || 'unknown'}.`,
      ),
    };
  } catch {
    return {
      installed: true,
      running: false,
      loggedIn: false,
      tailscaleIps: [],
      detail: redact('Could not parse `tailscale status --json` output.'),
    };
  }
}

export function detectGuidedHttpsOptions(
  whichFn: (bin: string) => string | null = (b) => Bun.which(b),
): GuidedHttpsOption[] {
  const hasTailscale = Boolean(whichFn('tailscale'));
  const hasMkcert = Boolean(whichFn('mkcert'));
  const hasOpenssl = Boolean(whichFn('openssl'));
  return [
    {
      kind: 'tailscale',
      available: hasTailscale,
      summary: 'Tailscale Serve / MagicDNS automatic Let’s Encrypt HTTPS certificate (zero trust warnings on phones).',
      steps: [
        'Enable MagicDNS and HTTPS Certificates in your Tailscale admin console.',
        'Run `tailscale serve --bg 4878` to expose GoodVibes over trusted HTTPS on your tailnet.',
      ],
    },
    {
      kind: 'mkcert',
      available: hasMkcert,
      summary: 'Local CA certificates generated by mkcert for trusted LAN HTTPS.',
      steps: [
        'Run `mkcert -install` once to trust the local CA.',
        'Run `mkcert goodvibes.local <lan-ip>` and point GoodVibes TLS cert/key settings at the generated PEM files.',
      ],
    },
    {
      kind: 'local-cert',
      available: hasOpenssl,
      summary: 'Bring your own PEM certificate and private key (or self-signed OpenSSL certificate).',
      steps: [
        'Provide paths to your TLS fullchain PEM and private key PEM in daemon TLS settings.',
      ],
    },
    {
      kind: 'built-in',
      available: true,
      summary: 'Plain HTTP fallback (local loopback or LAN) — relay E2EE works without local TLS, while Web Push and passkeys require HTTPS.',
      steps: [
        'Use E2EE Relay for encrypted phone access even when local HTTPS is not configured.',
      ],
    },
  ];
}

function defaultFileExists(p: string): boolean {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

export const GUIDED_HTTPS_HOST_RE = /^(?!-)[A-Za-z0-9._:-]{1,253}$/;

/**
 * Full v3-parity Guided HTTPS inspector (`inspectGuidedHttps`) with Tailscale MagicDNS detection,
 * existing local cert/key verification, mkcert command generation, and actionable CLI checklist.
 */
export async function inspectGuidedHttps(input: {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly certDir?: string | undefined;
  readonly configuredCertFile?: string | undefined;
  readonly configuredKeyFile?: string | undefined;
  readonly tailscaleRunner?: TailscaleCommandRunner | undefined;
  readonly whichFn?: ((bin: string) => string | null) | undefined;
  readonly fileExists?: ((p: string) => boolean) | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
} = {}): Promise<GuidedHttpsInspection> {
  const port = normalizeGuidedHttpsPort(input.port);
  const rawHost = (input.host ?? '').trim();
  if (rawHost && !GUIDED_HTTPS_HOST_RE.test(rawHost)) {
    throw new Error('Invalid guided HTTPS host: only alphanumeric characters, dots, underscores, colons, and hyphens are allowed');
  }
  const host = rawHost || 'goodvibes.local';
  const rawCertDir = (input.certDir ?? '').trim() || join(homedir(), '.goodvibes', 'v4', 'certs');
  if (CONTROL_CHAR_RE.test(rawCertDir)) {
    throw new Error('Invalid guided HTTPS certDir: control characters are not allowed');
  }
  const fileExists = input.fileExists ?? defaultFileExists;
  const whichFn = input.whichFn ?? ((b: string) => Bun.which(b));
  const extraSecrets = input.getExtraSecrets?.();
  const redact = (s: string): string => redactLocalText(s, extraSecrets);

  const tailscale = await detectTailscale({
    port,
    runner: input.tailscaleRunner,
    whichFn,
    getExtraSecrets: input.getExtraSecrets,
  });

  const certFile = input.configuredCertFile?.trim();
  const keyFile = input.configuredKeyFile?.trim();
  const localCertConfigured = Boolean(certFile && keyFile);
  const localCertExists = Boolean(certFile && keyFile && fileExists(certFile) && fileExists(keyFile));

  const mkcertBin = whichFn('mkcert');
  const mkcertCertFile = join(rawCertDir, 'lan-cert.pem');
  const mkcertKeyFile = join(rawCertDir, 'lan-key.pem');
  const safeCertDir = redact(rawCertDir);
  const safeMkcertCertFile = redact(mkcertCertFile);
  const safeMkcertKeyFile = redact(mkcertKeyFile);
  const safeHost = redact(host);
  const safeCertFile = certFile ? redact(certFile) : undefined;
  const safeKeyFile = keyFile ? redact(keyFile) : undefined;
  const safeMkcertBin = mkcertBin ? redact(mkcertBin) : undefined;
  const hostArgs = isLoopbackHostname(host) || isIpv4MappedLoopbackHostname(host) || isBindAllHostname(host)
    ? 'localhost 127.0.0.1'
    : `${shellSingleQuote(safeHost)} localhost 127.0.0.1`;
  const mkcertGenerateCommand = redact(
    `mkdir -p ${shellSingleQuote(safeCertDir)} && mkcert -cert-file ${shellSingleQuote(safeMkcertCertFile)} -key-file ${shellSingleQuote(safeMkcertKeyFile)} ${hostArgs}`,
  );

  const recommendedKind: GuidedHttpsInspection['recommendedKind'] =
    tailscale.installed && tailscale.loggedIn && tailscale.httpsUrl
      ? 'tailscale'
      : localCertConfigured && localCertExists
        ? 'local-cert'
        : mkcertBin
          ? 'mkcert'
          : 'built-in';

  const builtInCommand = redact(`goodvibes daemon --hostname 0.0.0.0 --port ${port}`);
  const checklist: string[] = [PLAIN_HTTP_FALLBACK_NOTE];
  if (tailscale.installed && tailscale.loggedIn && tailscale.httpsUrl && tailscale.serveCommand) {
    checklist.push(redact(`Tailscale Serve (${tailscale.magicDnsName}): ${tailscale.serveCommand} -> ${tailscale.httpsUrl}`));
  } else if (tailscale.installed) {
    checklist.push(redact(`Tailscale installed (${tailscale.detail}): sign in, enable MagicDNS, then run tailscale serve --bg http://127.0.0.1:${port}`));
  }
  if (localCertConfigured && localCertExists && safeCertFile) {
    checklist.push(redact(`Local TLS certificate ready: ${safeCertFile}`));
  }
  if (mkcertBin) {
    checklist.push(redact(`mkcert available: ${mkcertGenerateCommand}`));
  }
  checklist.push(redact(`Built-in / E2EE Relay fallback: ${builtInCommand}`));

  return {
    port,
    recommendedKind,
    tailscale,
    localCert: {
      configured: localCertConfigured,
      exists: localCertExists,
      ...(safeCertFile ? { certFile: safeCertFile } : {}),
      ...(safeKeyFile ? { keyFile: safeKeyFile } : {}),
    },
    mkcert: {
      available: Boolean(mkcertBin),
      ...(safeMkcertBin ? { binaryPath: safeMkcertBin } : {}),
      host: safeHost,
      certFile: safeMkcertCertFile,
      keyFile: safeMkcertKeyFile,
      generateCommand: mkcertGenerateCommand,
    },
    builtInCommand,
    unlocks: HTTPS_UNLOCKED_FEATURES,
    plainHttpNote: PLAIN_HTTP_FALLBACK_NOTE,
    checklist,
  };
}
