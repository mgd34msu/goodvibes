/**
 * Host-side domain-filtered egress proxy and host-side secret injection for
 * sandboxed exec commands.
 *
 * Security invariants:
 * 1. Domain allowlist is fail-closed: bare `*`, IP literals, `localhost`, and
 *    private/internal suffixes (`.local`, `.localhost`, `.internal`, `.home.arpa`)
 *    are always rejected.
 * 2. Every outbound connection resolves DNS once on the host (`dns.lookup` with
 *    `all: true`), verifies EVERY returned address is public (rejecting loopback,
 *    RFC1918, link-local / cloud metadata `169.254.0.0/16`, CGNAT `100.64.0.0/10`,
 *    ULA `fc00::/7`, IPv4-mapped IPv6 `::ffff:...`, NAT64 `64:ff9b::/96`,
 *    multicast, and reserved ranges), and connects directly to the pinned IP
 *    (eliminating DNS-rebinding TOCTOU).
 * 3. Secrets are resolved strictly on the host from `SecretStore` and injected
 *    only into requests targeting a matching allowlisted domain. Raw secret
 *    values never enter the sandbox environment, argv, files, or logs, and 3xx
 *    redirects are returned verbatim to the caller (never auto-followed by the
 *    host proxy) so a redirect cannot leak a credential cross-domain.
 * 4. On Linux (`bwrap`), the sandbox keeps `--unshare-net` and receives only a
 *    read-only bind mount of a private per-command directory holding the Unix
 *    domain socket (`egress.sock`) and loopback relay script (`bridge.py`). On
 *    macOS (`sandbox-exec`), Seatbelt keeps `(deny network*)` and allows only
 *    `(allow network-outbound (remote tcp "localhost:<ephemeralPort>"))`.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { accessSync, chmodSync, constants as fsConstants, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { logger } from '../../utils/logger.js';
import { sandboxEgressTotal } from '../../runtime/metrics.js';
import { getActiveTraceContext, injectTraceContextHeaders } from '../../runtime/telemetry/trace-context.js';

export const SANDBOX_EGRESS_MOUNT_DIR = '/run/gv-egress';
export const SANDBOX_EGRESS_SOCKET_PATH = `${SANDBOX_EGRESS_MOUNT_DIR}/egress.sock`;
export const SANDBOX_EGRESS_BRIDGE_PATH = `${SANDBOX_EGRESS_MOUNT_DIR}/bridge.py`;
export const SANDBOX_EGRESS_GATEWAY_PREFIX = '/__gv_https__/';

const DEFAULT_ALLOWED_PORTS: ReadonlySet<number> = new Set([80, 443]);
const MAX_HEADER_BYTES = 64 * 1024;
const IDLE_SOCKET_TIMEOUT_MS = 30_000;

const BLOCKED_HOSTNAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'] as const;
const FORBIDDEN_INJECTION_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
]);

const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const DOMAIN_PATTERN_RE =
  /^(\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;

/** Parsed host-side secret injection rule. */
export interface SandboxSecretInjectionRule {
  /** Normalized domain pattern (exact hostname or `*.domain`). */
  readonly domain: string;
  /** HTTP header name to inject (e.g. `Authorization`, `x-api-key`). */
  readonly header: string;
  /** Optional prefix prepended to the resolved secret (e.g. `Bearer `). */
  readonly prefix: string;
  /** Secret store key (without `goodvibes://secrets/` scheme). */
  readonly secretKey: string;
}

export type SecretResolver = (secretKey: string) => Promise<string | null>;

export type HostDnsLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface SandboxEgressProxyOptions {
  readonly allowedDomains: readonly string[];
  readonly secretInjections?: readonly SandboxSecretInjectionRule[] | undefined;
  readonly resolveSecret?: SecretResolver | undefined;
  readonly listenMode: 'unix' | 'tcp';
  /** Optional custom allowed upstream ports; defaults to `[80, 443]`. */
  readonly allowedPorts?: readonly number[] | undefined;
  /** Injectable DNS resolver for deterministic testing. */
  readonly dnsLookup?: HostDnsLookup | undefined;
  /**
   * Test-only flag permitting loopback upstream targets when verifying the
   * proxy against a local loopback test server. Never set in production.
   */
  readonly allowLoopbackTargetsForTest?: boolean | undefined;
  /**
   * Test-only flag disabling upstream TLS certificate validation for
   * self-signed loopback test certificates. Never set in production.
   */
  readonly allowInsecureTlsForTest?: boolean | undefined;
}

export interface RunningSandboxEgressProxy {
  readonly mode: 'unix' | 'tcp';
  /** Listening TCP port on `127.0.0.1` when `mode === 'tcp'`. */
  readonly port?: number | undefined;
  /** Per-command bearer/basic auth token required on TCP loopback connections (`mode === 'tcp'`). */
  readonly authToken?: string | undefined;
  /** Host directory holding `egress.sock` and `bridge.py` when `mode === 'unix'`. */
  readonly socketDir?: string | undefined;
  /** Host path to the Unix domain socket when `mode === 'unix'`. */
  readonly socketPath?: string | undefined;
  /** Normalized allowed domains enforced by this proxy. */
  readonly allowedDomains: readonly string[];
  /** Non-secret descriptions of configured injections (`domain:header`). */
  readonly injectionTargets: readonly string[];
  /** Close the proxy, destroy all active tunnels, and clean up temp files. */
  close(): Promise<void>;
}

/**
 * Validate and normalize one domain allowlist pattern (`api.github.com` or `*.github.com`).
 * Rejects bare `*`, IP literals, ports, paths, whitespace, and private/local suffixes.
 */
export function parseEgressDomainPattern(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  if (trimmed.includes('://') || trimmed.includes('/') || trimmed.includes(':') || /\s/.test(trimmed)) return null;
  if (!DOMAIN_PATTERN_RE.test(trimmed)) return null;
  const base = trimmed.startsWith('*.') ? trimmed.slice(2) : trimmed;
  if (base === 'localhost' || BLOCKED_HOSTNAME_SUFFIXES.some((s) => base.endsWith(s))) return null;
  const labels = base.split('.');
  const tld = labels[labels.length - 1] ?? '';
  // Reject all-numeric TLDs (IPv4 literals such as 127.0.0.1 or octal/hex variants).
  if (!/[a-z]/.test(tld)) return null;
  return trimmed;
}

export function isValidEgressDomainPattern(raw: string): boolean {
  return parseEgressDomainPattern(raw) !== null;
}

/**
 * Parse a `sandbox.secretInjections` entry:
 * - `<domain>|<Header-Name>|<secretKey>`
 * - `<domain>|<Header-Name>|<prefix>|<secretKey>`
 *
 * A `secretKey` may optionally carry the `goodvibes://secrets/` prefix.
 */
export function parseSecretInjectionRule(raw: string): SandboxSecretInjectionRule | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('|');
  if (parts.length !== 3 && parts.length !== 4) return null;
  const domain = parseEgressDomainPattern(parts[0] ?? '');
  if (!domain) return null;
  const header = (parts[1] ?? '').trim();
  if (!header || !HEADER_NAME_RE.test(header)) return null;
  if (FORBIDDEN_INJECTION_HEADERS.has(header.toLowerCase())) return null;
  const prefix = parts.length === 4 ? (parts[2] ?? '') : '';
  if (/[\r\n\0]/.test(prefix)) return null;
  const rawKey = (parts.length === 4 ? parts[3] : parts[2])?.trim() ?? '';
  if (!rawKey || /[\r\n\0\s]/.test(rawKey)) return null;
  const secretKey = rawKey.startsWith('goodvibes://secrets/')
    ? rawKey.slice('goodvibes://secrets/'.length)
    : rawKey;
  if (!secretKey) return null;
  return { domain, header, prefix, secretKey };
}

export function isValidSecretInjectionRule(raw: string): boolean {
  return parseSecretInjectionRule(raw) !== null;
}

/** Normalize a target hostname from HTTP `Host` / URL / `CONNECT` authority. */
export function normalizeTargetHostname(raw: string): string | null {
  const lowered = raw.trim().toLowerCase().replace(/\.$/, '');
  if (!lowered || lowered.length > 253) return null;
  if (lowered.startsWith('[') || lowered.includes(':') || lowered.includes('/') || /\s/.test(lowered)) return null;
  if (net.isIP(lowered) !== 0) return null;
  if (lowered.startsWith('*.') || !DOMAIN_PATTERN_RE.test(lowered)) return null;
  if (lowered === 'localhost' || BLOCKED_HOSTNAME_SUFFIXES.some((s) => lowered.endsWith(s))) return null;
  const labels = lowered.split('.');
  const tld = labels[labels.length - 1] ?? '';
  if (!/[a-z]/.test(tld)) return null;
  return lowered;
}

/** Return true iff `hostname` matches at least one normalized allowlist pattern. */
export function matchesEgressDomain(hostname: string, patterns: readonly string[]): boolean {
  const normalized = normalizeTargetHostname(hostname);
  if (!normalized) return false;
  for (const rawPattern of patterns) {
    const pattern = parseEgressDomainPattern(rawPattern);
    if (!pattern) continue;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // includes leading '.'
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) {
        return true;
      }
    } else if (normalized === pattern) {
      return true;
    }
  }
  return false;
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isBlockedIpv4(ip: string, allowLoopback: boolean): boolean {
  const octets = parseIpv4Octets(ip);
  if (!octets) return true;
  const [a, b, c] = octets;
  if (a === 127) return !allowLoopback; // 127.0.0.0/8 loopback
  if (a === 0) return true; // 0.0.0.0/8 unspecified
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // multicast + reserved + broadcast
  return false;
}

function expandIpv6Groups(ip: string): number[] | null {
  const withoutZone = ip.split('%')[0]!.toLowerCase();
  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1 or 64:ff9b::169.254.169.254)
  let work = withoutZone;
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const octets = parseIpv4Octets(work.slice(lastColon + 1));
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 1) return null;
  const full = [...left, ...Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups: number[] = [];
  for (const g of full) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
}

/**
 * Return true when `ip` is a loopback, private, link-local, metadata, or reserved address.
 * IPv6 uses a fail-closed Global Unicast (`2000::/3`) allowlist (plus `::ffff:0:0/96`
 * delegated to IPv4 checks, and `::1` only when `allowLoopback` is true) so local-use
 * NAT64 (`64:ff9b:1::/48`), IPv4-compatible (`::/96`), IPv4-translated (`::ffff:0:0:0/96`),
 * 6to4 (`2002::/16`), Teredo (`2001::/32`), ULA, link-local, and reserved ranges are all blocked.
 */
export function isBlockedIpAddress(ip: string, allowLoopback = false): boolean {
  const trimmed = ip.trim();
  const kind = net.isIP(trimmed);
  if (kind === 4) return isBlockedIpv4(trimmed, allowLoopback);
  if (kind !== 6) return true;
  const groups = expandIpv6Groups(trimmed);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [number, number, number, number, number, number, number, number];
  const allZeroPrefix6 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0;
  // ::1 loopback (allowed only when allowLoopback is true)
  if (allZeroPrefix6 && g6 === 0 && g7 === 1) return !allowLoopback;
  // ::ffff:0:0/96 IPv4-mapped IPv6 -> delegate strictly to IPv4 policy
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const mapped = `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`;
    return isBlockedIpv4(mapped, allowLoopback);
  }
  // Fail-closed: only Global Unicast 2000::/3 may pass
  if ((g0 & 0xe000) !== 0x2000) return true;
  // Block IETF protocol assignments 2001::/23 (includes Teredo 2001::/32 and benchmarking 2001:2::/48)
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return true;
  // Block documentation 2001:db8::/32
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // Block 6to4 2002::/16 (embeds arbitrary IPv4 addresses)
  if (g0 === 0x2002) return true;
  return false;
}

interface ResolvedTarget {
  readonly hostname: string;
  readonly port: number;
  readonly pinnedAddress: string;
  readonly family: 4 | 6;
}

async function resolveAllowedTarget(
  rawHostname: string,
  port: number,
  allowedDomains: readonly string[],
  allowedPorts: ReadonlySet<number>,
  lookup: HostDnsLookup,
  allowLoopback: boolean,
): Promise<{ readonly ok: true; readonly target: ResolvedTarget } | { readonly ok: false; readonly status: number; readonly reason: string }> {
  const hostname = normalizeTargetHostname(rawHostname);
  if (!hostname) {
    sandboxEgressTotal.add(1, { egress_action: 'deny' });
    return { ok: false, status: 403, reason: 'Target host is not a permitted domain name.' };
  }
  if (!Number.isInteger(port) || !allowedPorts.has(port)) {
    sandboxEgressTotal.add(1, { egress_action: 'deny' });
    return { ok: false, status: 403, reason: `Target port ${port} is not permitted by sandbox egress policy.` };
  }
  if (!matchesEgressDomain(hostname, allowedDomains)) {
    sandboxEgressTotal.add(1, { egress_action: 'deny' });
    return { ok: false, status: 403, reason: `Domain "${hostname}" is not on sandbox.egressDomains.` };
  }
  let addresses: readonly LookupAddress[];
  try {
    addresses = await lookup(hostname);
  } catch {
    sandboxEgressTotal.add(1, { egress_action: 'dns_error' });
    return { ok: false, status: 502, reason: `DNS resolution failed for "${hostname}".` };
  }
  if (addresses.length === 0) {
    sandboxEgressTotal.add(1, { egress_action: 'dns_error' });
    return { ok: false, status: 502, reason: `DNS returned no addresses for "${hostname}".` };
  }
  // Reject the host if ANY resolved record points at a blocked/private address
  // (prevents dual-record SSRF / DNS rebinding tricks).
  for (const addr of addresses) {
    if (isBlockedIpAddress(addr.address, allowLoopback)) {
      sandboxEgressTotal.add(1, { egress_action: 'deny' });
      return { ok: false, status: 403, reason: `Resolved address for "${hostname}" is blocked by SSRF policy.` };
    }
  }
  const chosen = addresses[0]!;
  return {
    ok: true,
    target: {
      hostname,
      port,
      pinnedAddress: chosen.address,
      family: chosen.family === 6 ? 6 : 4,
    },
  };
}

/**
 * Resolve host-side secret headers matching `hostname`. Never throws secret values;
 * fails closed if a matched rule resolves to a header-injection-unsafe string.
 */
async function buildInjectedHeaders(
  hostname: string,
  rules: readonly SandboxSecretInjectionRule[],
  resolveSecret: SecretResolver | undefined,
): Promise<{ readonly ok: true; readonly headers: Record<string, string> } | { readonly ok: false; readonly reason: string }> {
  if (!resolveSecret || rules.length === 0) return { ok: true, headers: {} };
  const headers: Record<string, string> = {};
  for (const rule of rules) {
    if (!matchesEgressDomain(hostname, [rule.domain])) continue;
    let secretValue: string | null;
    try {
      secretValue = await resolveSecret(rule.secretKey);
    } catch {
      return { ok: false, reason: `Failed to resolve configured secret for header "${rule.header}".` };
    }
    if (secretValue === null || secretValue === '') continue;
    if (/[\r\n\0]/.test(secretValue)) {
      return { ok: false, reason: `Configured secret for header "${rule.header}" contains invalid control characters.` };
    }
    headers[rule.header] = `${rule.prefix}${secretValue}`;
  }
  return { ok: true, headers };
}

function parseConnectAuthority(authority: string): { readonly host: string; readonly port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed || trimmed.startsWith('[')) return null;
  const idx = trimmed.lastIndexOf(':');
  if (idx <= 0 || idx === trimmed.length - 1) return null;
  const host = trimmed.slice(0, idx);
  const portStr = trimmed.slice(idx + 1);
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function verifyProxyBasicAuth(headerValue: string | string[] | undefined, expectedToken: string): boolean {
  const raw = Array.isArray(headerValue) ? headerValue[0] : headerValue;
  if (!raw || !raw.startsWith('Basic ')) return false;
  let decoded: string;
  try {
    decoded = Buffer.from(raw.slice(6).trim(), 'base64').toString('utf8');
  } catch {
    return false;
  }
  const sep = decoded.indexOf(':');
  if (sep === -1) return false;
  return constantTimeEqual(decoded.slice(sep + 1), expectedToken);
}

function parseForwardTarget(
  rawUrl: string,
  requiredGatewayToken?: string,
): { readonly scheme: 'http' | 'https'; readonly host: string; readonly port: number; readonly path: string; readonly gatewayAuthFailed?: boolean } | null {
  // 1. Host-terminated TLS gateway path:
  //    - Unix socket mode: /__gv_https__/<host>[:<port>]/<path>
  //    - Authenticated TCP mode: /__gv_https__/<token>/<host>[:<port>]/<path>
  if (rawUrl.startsWith(SANDBOX_EGRESS_GATEWAY_PREFIX)) {
    let rest = rawUrl.slice(SANDBOX_EGRESS_GATEWAY_PREFIX.length);
    if (requiredGatewayToken !== undefined) {
      const tokSlash = rest.indexOf('/');
      if (tokSlash <= 0) return { scheme: 'https', host: '', port: 443, path: '/', gatewayAuthFailed: true };
      const suppliedToken = rest.slice(0, tokSlash);
      if (!constantTimeEqual(suppliedToken, requiredGatewayToken)) {
        return { scheme: 'https', host: '', port: 443, path: '/', gatewayAuthFailed: true };
      }
      rest = rest.slice(tokSlash + 1);
    }
    const slashIdx = rest.indexOf('/');
    const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    const path = slashIdx === -1 ? '/' : rest.slice(slashIdx);
    if (/[\x00-\x1f\x7f]/.test(path)) return null;
    if (!authority || authority.includes('@') || authority.startsWith('[')) return null;
    const colonIdx = authority.lastIndexOf(':');
    let host = authority;
    let port = 443;
    if (colonIdx !== -1) {
      host = authority.slice(0, colonIdx);
      const portStr = authority.slice(colonIdx + 1);
      if (!/^\d{1,5}$/.test(portStr)) return null;
      port = Number(portStr);
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { scheme: 'https', host, port, path };
  }
  // 2. Standard HTTP proxy absolute-URI: http://<host>[:<port>]/<path>
  if (/^http:\/\//i.test(rawUrl)) {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password) return null;
    const port = parsed.port ? Number(parsed.port) : 80;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const fullPath = `${parsed.pathname}${parsed.search}`;
    if (/[\x00-\x1f\x7f]/.test(fullPath)) return null;
    return {
      scheme: 'http',
      host: parsed.hostname,
      port,
      path: fullPath,
    };
  }
  return null;
}

function sanitizeOutgoingHeaders(
  incoming: http.IncomingHttpHeaders,
  targetHost: string,
  targetPort: number,
  scheme: 'http' | 'https',
  injected: Record<string, string>,
): http.OutgoingHttpHeaders {
  const injectedLower = new Set(Object.keys(injected).map((k) => k.toLowerCase()));
  // Respect any header names listed in Connection: header as hop-by-hop too.
  const dynamicHopByHop = new Set<string>();
  const connHeader = incoming['connection'];
  if (typeof connHeader === 'string') {
    for (const token of connHeader.split(',')) {
      const cleaned = token.trim().toLowerCase();
      if (cleaned) dynamicHopByHop.add(cleaned);
    }
  }
  const out: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHopByHop.has(lower)) continue;
    if (lower === 'host' || injectedLower.has(lower)) continue;
    out[key] = value;
  }
  const defaultPort = scheme === 'https' ? 443 : 80;
  out['Host'] = targetPort === defaultPort ? targetHost : `${targetHost}:${targetPort}`;
  for (const [key, value] of Object.entries(injected)) {
    out[key] = value;
  }
  return out;
}

/**
 * Tiny stdlib-only Python3 loopback-to-Unix-socket relay mounted read-only at
 * `/run/gv-egress/bridge.py` inside Linux `--unshare-net` bwrap sandboxes.
 * Binds an ephemeral port on the sandbox's private `127.0.0.1`, exports
 * `HTTP_PROXY`/`HTTPS_PROXY`/`GOODVIBES_EGRESS_GATEWAY`, runs the command, and
 * exits with the child's exit code (dying automatically with `--die-with-parent`).
 */
const LINUX_EGRESS_BRIDGE_PYTHON = `import os, socket, subprocess, sys, threading

SOCK_PATH = ${JSON.stringify(SANDBOX_EGRESS_SOCKET_PATH)}

def pipe(src, dst):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    finally:
        try:
            dst.shutdown(socket.SHUT_WR)
        except OSError:
            pass

def handle(client):
    upstream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        upstream.connect(SOCK_PATH)
    except OSError:
        client.close()
        upstream.close()
        return
    t1 = threading.Thread(target=pipe, args=(client, upstream), daemon=True)
    t2 = threading.Thread(target=pipe, args=(upstream, client), daemon=True)
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    client.close()
    upstream.close()

def serve(listener):
    while True:
        try:
            client, _ = listener.accept()
        except OSError:
            break
        threading.Thread(target=handle, args=(client,), daemon=True).start()

def main():
    args = sys.argv[1:]
    if args and args[0] == "--":
        args = args[1:]
    if not args:
        sys.exit(2)
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", 0))
    listener.listen(128)
    port = listener.getsockname()[1]
    threading.Thread(target=serve, args=(listener,), daemon=True).start()
    env = os.environ.copy()
    proxy_url = f"http://127.0.0.1:{port}"
    env["HTTP_PROXY"] = proxy_url
    env["HTTPS_PROXY"] = proxy_url
    env["http_proxy"] = proxy_url
    env["https_proxy"] = proxy_url
    env["ALL_PROXY"] = proxy_url
    env["NO_PROXY"] = "localhost,127.0.0.1,::1"
    env["no_proxy"] = "localhost,127.0.0.1,::1"
    env["GOODVIBES_EGRESS_SOCKET"] = SOCK_PATH
    env["GOODVIBES_EGRESS_GATEWAY"] = f"{proxy_url}${SANDBOX_EGRESS_GATEWAY_PREFIX.slice(0, -1)}"
    try:
        rc = subprocess.call(args, env=env)
    finally:
        try:
            listener.close()
        except OSError:
            pass
    sys.exit(128 - rc if rc < 0 else rc)

if __name__ == "__main__":
    main()
`;

let cachedSandboxPython3Path: string | null | undefined;

const BWRAP_MOUNTED_SYSTEM_PREFIXES = ['/usr/', '/bin/', '/lib/', '/lib64/', '/nix/store/'] as const;

/**
 * Locate an executable `python3` whose canonical `realpath` resides inside the
 * read-only system trees mounted by bubblewrap (`/usr`, `/bin`, `/lib`, `/lib64`, `/nix/store`),
 * skipping pyenv/mise/conda/venv shims earlier on PATH.
 */
export function resolveSandboxPython3Path(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env === process.env && cachedSandboxPython3Path !== undefined) return cachedSandboxPython3Path;
  const pathDirs = (env['PATH'] ?? '').split(delimiter).filter(Boolean);
  const searchDirs = [...new Set([...pathDirs, '/usr/bin', '/bin', '/run/current-system/sw/bin'])];
  let found: string | null = null;
  for (const dir of searchDirs) {
    const candidate = join(dir, 'python3');
    try {
      const canonical = realpathSync(candidate);
      if (!statSync(canonical).isFile()) continue;
      accessSync(canonical, fsConstants.X_OK);
      if (BWRAP_MOUNTED_SYSTEM_PREFIXES.some((prefix) => canonical.startsWith(prefix))) {
        found = canonical;
        break;
      }
    } catch {
      // continue searching
    }
  }
  if (env === process.env) cachedSandboxPython3Path = found;
  return found;
}

/** Backwards-compatible alias for {@link resolveSandboxPython3Path}. */
export function resolveHostPython3Path(env: NodeJS.ProcessEnv = process.env): string | null {
  return resolveSandboxPython3Path(env);
}

/**
 * Start an ephemeral per-command host-side egress proxy enforcing domain
 * allowlists, pinned DNS anti-SSRF checks, and host-side secret injection.
 */
export async function startSandboxEgressProxy(
  options: SandboxEgressProxyOptions,
): Promise<RunningSandboxEgressProxy> {
  const allowedDomains = [...new Set(
    options.allowedDomains
      .map(parseEgressDomainPattern)
      .filter((d): d is string => d !== null),
  )];
  const secretInjections = options.secretInjections ?? [];
  const allowedPorts = new Set<number>(options.allowedPorts ?? DEFAULT_ALLOWED_PORTS);
  const allowLoopback = options.allowLoopbackTargetsForTest === true;
  const allowInsecureTls = options.allowInsecureTlsForTest === true;
  const tcpAuthToken = options.listenMode === 'tcp' ? randomBytes(16).toString('hex') : undefined;
  const lookup: HostDnsLookup = options.dnsLookup
    ?? ((hostname) => dnsLookup(hostname, { all: true, verbatim: true }));
  const capturedTraceContext = getActiveTraceContext();

  let closed = false;
  const activeSockets = new Set<net.Socket>();
  const trackSocket = (sock: net.Socket): void => {
    if (closed) {
      try { sock.destroy(); } catch { /* best-effort */ }
      return;
    }
    activeSockets.add(sock);
    sock.setTimeout(IDLE_SOCKET_TIMEOUT_MS, () => {
      sock.destroy();
    });
    sock.once('close', () => {
      activeSockets.delete(sock);
    });
  };

  const server = http.createServer({ maxHeaderSize: MAX_HEADER_BYTES }, (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    // Reject TRACE/TRACK unconditionally to prevent XST reflection of host-injected secret headers.
    if (method === 'TRACE' || method === 'TRACK') {
      res.writeHead(405, { 'Content-Type': 'text/plain' });
      res.end('TRACE/TRACK methods are disabled by sandbox egress policy.\n');
      return;
    }

    const rawUrl = req.url ?? '';
    const isGatewayUrl = rawUrl.startsWith(SANDBOX_EGRESS_GATEWAY_PREFIX);
    if (tcpAuthToken !== undefined && !isGatewayUrl && !verifyProxyBasicAuth(req.headers['proxy-authorization'], tcpAuthToken)) {
      res.writeHead(407, {
        'Content-Type': 'text/plain',
        'Proxy-Authenticate': 'Basic realm="goodvibes-sandbox-egress"',
      });
      res.end('Proxy authentication required.\n');
      return;
    }

    const parsed = parseForwardTarget(rawUrl, tcpAuthToken);
    if (parsed?.gatewayAuthFailed) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Invalid sandbox egress gateway token.\n');
      return;
    }
    if (!parsed) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Sandbox egress proxy requires an absolute http:// URL or /__gv_https__/<host>/<path> gateway path.\n');
      return;
    }

    void (async () => {
      const resolved = await resolveAllowedTarget(
        parsed.host,
        parsed.port,
        allowedDomains,
        allowedPorts,
        lookup,
        allowLoopback,
      );
      if (closed || res.destroyed || req.destroyed) return;
      if (!resolved.ok) {
        if (!res.headersSent) {
          res.writeHead(resolved.status, { 'Content-Type': 'text/plain' });
          res.end(`${resolved.reason}\n`);
        }
        return;
      }

      // Never transmit host-injected credentials over cleartext HTTP in production.
      const hasMatchingSecretRule = secretInjections.some((r) => matchesEgressDomain(resolved.target.hostname, [r.domain]));
      if (hasMatchingSecretRule && parsed.scheme !== 'https' && !allowLoopback) {
        sandboxEgressTotal.add(1, { egress_action: 'deny' });
        if (!res.headersSent) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('Host-side secret injection requires HTTPS via GOODVIBES_EGRESS_GATEWAY (cleartext HTTP refused).\n');
        }
        return;
      }

      const injected = await buildInjectedHeaders(resolved.target.hostname, secretInjections, options.resolveSecret);
      if (closed || res.destroyed || req.destroyed) return;
      if (!injected.ok) {
        sandboxEgressTotal.add(1, { egress_action: 'deny' });
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end(`${injected.reason}\n`);
        }
        return;
      }

      sandboxEgressTotal.add(1, { egress_action: 'allow' });

      const outHeaders = sanitizeOutgoingHeaders(
        req.headers,
        resolved.target.hostname,
        resolved.target.port,
        parsed.scheme,
        injected.headers,
      );
      const activeTrace = getActiveTraceContext() ?? capturedTraceContext;
      if (activeTrace && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'traceparent')) {
        const traceHeaders: Record<string, string> = {};
        injectTraceContextHeaders(traceHeaders, activeTrace);
        if (traceHeaders['traceparent']) {
          outHeaders['traceparent'] = traceHeaders['traceparent'];
          if (
            traceHeaders['tracestate']
            && !Object.keys(outHeaders).some((k) => k.toLowerCase() === 'tracestate')
          ) {
            outHeaders['tracestate'] = traceHeaders['tracestate'];
          }
        }
      }

      const onUpstreamResponse = (upRes: http.IncomingMessage): void => {
        if (closed || res.destroyed) {
          upRes.destroy();
          return;
        }
        // Never follow redirects automatically on the host; strip hop-by-hop headers and forward verbatim.
        const respHeaders: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          if (v === undefined) continue;
          if (HOP_BY_HOP_HEADERS.has(k.toLowerCase())) continue;
          respHeaders[k] = v;
        }
        res.writeHead(upRes.statusCode ?? 502, respHeaders);
        const failClientOnTruncatedUpstream = (): void => {
          if (!res.writableEnded && !res.destroyed) {
            res.destroy();
          }
        };
        upRes.on('aborted', failClientOnTruncatedUpstream);
        upRes.on('error', failClientOnTruncatedUpstream);
        upRes.pipe(res);
      };

      // Use `agent: false` so each command owns isolated upstream sockets and never
      // shares or destroys pooled keep-alive sockets in globalAgent.
      const upstreamReq = parsed.scheme === 'https'
        ? https.request(
            {
              agent: false,
              host: resolved.target.pinnedAddress,
              port: resolved.target.port,
              family: resolved.target.family,
              servername: resolved.target.hostname,
              rejectUnauthorized: !allowInsecureTls,
              method,
              path: parsed.path,
              headers: outHeaders,
              timeout: IDLE_SOCKET_TIMEOUT_MS,
            },
            onUpstreamResponse,
          )
        : http.request(
            {
              agent: false,
              host: resolved.target.pinnedAddress,
              port: resolved.target.port,
              family: resolved.target.family,
              method,
              path: parsed.path,
              headers: outHeaders,
              timeout: IDLE_SOCKET_TIMEOUT_MS,
            },
            onUpstreamResponse,
          );

      upstreamReq.on('socket', (sock) => trackSocket(sock));
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream request timed out'));
      });
      upstreamReq.on('error', () => {
        if (!res.headersSent && !res.destroyed) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Sandbox egress proxy upstream request failed.\n');
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
      req.on('aborted', () => {
        upstreamReq.destroy();
      });
      req.on('error', () => {
        upstreamReq.destroy();
      });
      res.on('close', () => {
        if (!res.writableEnded) {
          upstreamReq.destroy();
        }
      });
      req.pipe(upstreamReq);
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Sandbox egress proxy internal error.\n');
      }
    });
  });

  server.on('connection', (sock) => trackSocket(sock));

  server.on('connect', (req, clientSocket, head) => {
    const netClient = clientSocket as net.Socket;
    let upstream: net.Socket | null = null;
    let tunnelEstablished = false;
    const teardown = (): void => {
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!netClient.destroyed) netClient.destroy();
    };
    // Attach an error handler immediately: http.Server detaches its default socket
    // error listener before emitting 'connect', so an early RST during DNS lookup
    // would otherwise crash the host process with an unhandled 'error' event.
    netClient.on('error', teardown);
    trackSocket(netClient);
    if (tcpAuthToken !== undefined && !verifyProxyBasicAuth(req.headers['proxy-authorization'], tcpAuthToken)) {
      netClient.end(
        'HTTP/1.1 407 Proxy Authentication Required\r\n'
        + 'Proxy-Authenticate: Basic realm="goodvibes-sandbox-egress"\r\n'
        + 'Content-Type: text/plain\r\n\r\nProxy authentication required.\n',
      );
      return;
    }
    const parsed = parseConnectAuthority(req.url ?? '');
    if (!parsed) {
      netClient.end('HTTP/1.1 400 Bad Request\r\nContent-Type: text/plain\r\n\r\nInvalid CONNECT authority.\n');
      return;
    }

    void (async () => {
      const resolved = await resolveAllowedTarget(
        parsed.host,
        parsed.port,
        allowedDomains,
        allowedPorts,
        lookup,
        allowLoopback,
      );
      if (closed || netClient.destroyed) return;
      if (!resolved.ok) {
        netClient.end(
          `HTTP/1.1 ${resolved.status} ${resolved.status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\n`
          + `Content-Type: text/plain\r\n\r\n${resolved.reason}\n`,
        );
        return;
      }

      sandboxEgressTotal.add(1, { egress_action: 'allow' });

      const up = net.connect({
        host: resolved.target.pinnedAddress,
        port: resolved.target.port,
        family: resolved.target.family,
      });
      upstream = up;
      trackSocket(up);
      if (closed || netClient.destroyed) {
        up.destroy();
        return;
      }

      up.once('connect', () => {
        if (closed || netClient.destroyed) {
          up.destroy();
          return;
        }
        tunnelEstablished = true;
        netClient.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) up.write(head);
        up.pipe(netClient);
        netClient.pipe(up);
      });
      up.on('error', () => {
        if (!tunnelEstablished && !netClient.destroyed) {
          netClient.end('HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\n\r\nUpstream connection failed.\n');
          if (!up.destroyed) up.destroy();
        } else {
          teardown();
        }
      });
      netClient.on('close', () => {
        if (!up.destroyed) up.destroy();
      });
      up.on('close', () => {
        if (!netClient.destroyed) netClient.destroy();
      });
    })().catch(() => {
      if (!tunnelEstablished && !netClient.destroyed) {
        netClient.end('HTTP/1.1 500 Internal Server Error\r\n\r\n');
      } else {
        teardown();
      }
    });
  });

  let socketDir: string | undefined;
  let socketPath: string | undefined;
  let port: number | undefined;

  if (options.listenMode === 'unix') {
    socketDir = mkdtempSync(join(tmpdir(), 'gv-egress-'));
    chmodSync(socketDir, 0o700);
    socketPath = join(socketDir, 'egress.sock');
    const bridgeFile = join(socketDir, 'bridge.py');
    writeFileSync(bridgeFile, LINUX_EGRESS_BRIDGE_PYTHON, { mode: 0o444 });
    try {
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(socketPath!, () => {
          server.removeListener('error', rejectListen);
          resolveListen();
        });
      });
      chmodSync(socketPath, 0o600);
    } catch (err) {
      try { server.close(); } catch { /* best-effort */ }
      try { rmSync(socketDir, { recursive: true, force: true }); } catch { /* best-effort */ }
      throw err;
    }
  } else {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', rejectListen);
        resolveListen();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind sandbox egress proxy TCP loopback port.');
    }
    port = addr.port;
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const sock of activeSockets) {
      try { sock.destroy(); } catch { /* best-effort */ }
    }
    activeSockets.clear();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
    if (socketDir) {
      try {
        rmSync(socketDir, { recursive: true, force: true });
      } catch (err) {
        logger.debug('[sandbox-egress-proxy] failed to remove temp socket dir', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };

  return {
    mode: options.listenMode,
    ...(port !== undefined ? { port } : {}),
    ...(tcpAuthToken !== undefined ? { authToken: tcpAuthToken } : {}),
    ...(socketDir !== undefined ? { socketDir } : {}),
    ...(socketPath !== undefined ? { socketPath } : {}),
    allowedDomains,
    injectionTargets: secretInjections.map((r) => `${r.domain}:${r.header}`),
    close,
  };
}
