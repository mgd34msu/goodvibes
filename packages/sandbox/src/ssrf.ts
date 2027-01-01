import http from 'node:http';
import https from 'node:https';
import { pipeline, type Readable } from 'node:stream';
import { createGunzip, type Gunzip } from 'node:zlib';
import { fileSizeText } from '@goodvibes/contracts/file-size';
import { isNeverSentCode, sentUnreadable, whyNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { checkConnectionsTo, takingAt } from './connection-checks.ts';
import { lookUpName, type FoundAddresses } from './dns-lookup.ts';
import { Pace } from './cooperative-scheduling.ts';
import { unrefTimer } from './spawn.ts';
import { sayWhatArrives } from './idle-timeout-request.ts';
import { abortReason, keepRunning, withinLimit } from './abortable-wait.ts';

const RESTRICTED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'instance-data.ec2.internal',
  '0.0.0.0',
  '100.100.100.200',
  '168.63.129.16',
]);

const EGRESS_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Public request metadata headers allowed to follow a redirect to another origin; all other caller headers are stripped. */
const CROSS_ORIGIN_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-length',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
]);

function normalizeHostForSsrf(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.+$/, '').replace(/\.+$/, '');
}

function isPrivateIpv4(a: number, b: number, c = 0): boolean {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF protocol assignments
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Alibaba IMDS
  return false;
}

function isMetadataIpv4(a: number, b: number, c: number, d: number): boolean {
  return (
    (a === 169 && b === 254) // AWS/GCP/Azure/DO/Oracle IMDS + ECS/EKS link-local
    || (a === 100 && b === 100 && c === 100 && d === 200) // Alibaba Cloud IMDS
    || (a === 168 && b === 63 && c === 129 && d === 16) // Azure WireServer / HostGAPlugin
  );
}

/**
 * Parse canonical AND non-canonical IPv4 literals (decimal integer `2130706433`,
 * hex `0x7f000001`, octal `0177.0.0.1`, shorthand `127.1` / `169.254.43518`).
 * Returns `[a, b, c, d]` or `null` if `host` is not an IPv4 numeric form.
 */
export function parseIpv4AnyForm(host: string): [number, number, number, number] | null {
  if (!host || host.includes(':')) return null;
  const parts = host.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!part) return null;
    let val: number;
    if (/^0x[0-9a-f]+$/i.test(part)) {
      val = Number.parseInt(part.slice(2), 16);
    } else if (/^0[0-7]+$/.test(part)) {
      val = Number.parseInt(part, 8);
    } else if (/^\d+$/.test(part)) {
      val = Number.parseInt(part, 10);
    } else {
      return null;
    }
    if (!Number.isFinite(val) || val < 0) return null;
    nums.push(val);
  }
  // Standard inet_aton / WHATWG URL IPv4 reconstruction
  const lastMax = 2 ** (8 * (5 - nums.length)) - 1;
  for (let i = 0; i < nums.length - 1; i += 1) {
    if (nums[i]! > 255) return null;
  }
  const last = nums[nums.length - 1]!;
  if (last > lastMax) return null;
  let full = last;
  for (let i = 0; i < nums.length - 1; i += 1) {
    full += nums[i]! * 2 ** (8 * (3 - i));
  }
  if (full < 0 || full > 0xffffffff) return null;
  return [
    (full >>> 24) & 0xff,
    (full >>> 16) & 0xff,
    (full >>> 8) & 0xff,
    full & 0xff,
  ];
}

export function parseIpv6Hextets(host: string): number[] | null {
  const parts = host.split('::');
  if (parts.length > 2) return null;
  const parseSide = (s: string, allowEmbeddedIpv4: boolean): number[] | null => {
    if (!s) return [];
    const tokens = s.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes('.') && allowEmbeddedIpv4 && i === tokens.length - 1) {
        // Strict canonical dotted-decimal IPv4 (reject leading zeros like `012` which are ambiguous octal/decimal)
        const m = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(tok);
        if (!m) return null;
        const o = m.slice(1).map((x) => Number.parseInt(x, 10));
        if (o.some((v) => v > 255)) return null;
        out.push((o[0]! << 8) | o[1]!, (o[2]! << 8) | o[3]!);
      } else if (/^[0-9a-f]{1,4}$/i.test(tok)) {
        out.push(Number.parseInt(tok, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const left = parseSide(parts[0] ?? '', parts.length === 1);
  const right = parts.length === 2 ? parseSide(parts[1] ?? '', true) : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Canonical cloud-metadata endpoint detector for the entire GoodVibes monorepo.
 * Blocks AWS/GCP/Azure `169.254.169.254`, Azure WireServer `168.63.129.16`,
 * Alibaba `100.100.100.200`, AWS IPv6 `fd00:ec2::/32` (IMDS `::254`, EKS/ECS `::23`, DNS `::253`),
 * GCP `metadata.google.internal` / `metadata.goog`, non-canonical IPv4 forms, Teredo XOR-encoded
 * IPv4, and IPv6-embedded/NAT64/6to4 forms.
 */
export function isCloudMetadataHost(rawHost: string): boolean {
  const host = normalizeHostForSsrf(rawHost);
  if (
    host === '169.254.169.254'
    || host === '168.63.129.16'
    || host === '100.100.100.200'
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'instance-data'
    || host === 'instance-data.ec2.internal'
    || host === 'fd00:ec2::254'
    || host === 'fd00:ec2::23'
  ) {
    return true;
  }
  const v4 = parseIpv4AnyForm(host);
  if (v4 && isMetadataIpv4(v4[0], v4[1], v4[2], v4[3])) {
    return true;
  }
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) return true; // fail closed on unparseable IPv6
    // AWS IPv6 EC2 instance-local prefix fd00:ec2::/32 (IMDS ::254, EKS/ECS ::23, DNS ::253, NTP ::123)
    if (h[0] === 0xfd00 && h[1] === 0x0ec2) {
      return true;
    }
    const isEmbeddedV4 =
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0 || h[5] === 0xffff))
      || (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0)
      || (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0)
      || (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001)
      || h[5] === 0x5efe;
    if (isEmbeddedV4) {
      const a = (h[6]! >> 8) & 0xff;
      const b = h[6]! & 0xff;
      const c = (h[7]! >> 8) & 0xff;
      const d = h[7]! & 0xff;
      if (isMetadataIpv4(a, b, c, d)) return true;
    }
    if (h[0] === 0x2002) {
      const a = (h[1]! >> 8) & 0xff;
      const b = h[1]! & 0xff;
      const c = (h[2]! >> 8) & 0xff;
      const d = h[2]! & 0xff;
      if (isMetadataIpv4(a, b, c, d)) return true;
    }
    // Teredo 2001:0000::/32 — RFC 4380 stores obfuscated IPv4 in last 32 bits XOR 0xffff
    if (h[0] === 0x2001 && h[1] === 0x0000) {
      const w6 = h[6]! ^ 0xffff;
      const w7 = h[7]! ^ 0xffff;
      const a = (w6 >> 8) & 0xff;
      const b = w6 & 0xff;
      const c = (w7 >> 8) & 0xff;
      const d = w7 & 0xff;
      if (isMetadataIpv4(a, b, c, d)) return true;
      // Also check server IPv4 in hextets 2-3
      const sa = (h[2]! >> 8) & 0xff;
      const sb = h[2]! & 0xff;
      const sc = (h[3]! >> 8) & 0xff;
      const sd = h[3]! & 0xff;
      if (isMetadataIpv4(sa, sb, sc, sd)) return true;
    }
  }
  return false;
}

/**
 * Canonical SSRF host validator for the entire GoodVibes monorepo.
 * Uses full IPv4 (including decimal/hex/octal/shorthand) and IPv6 hextet parsing (blocking loopback,
 * RFC1918, CGNAT, multicast, link-local, site-local, ULA, NAT64, 6to4, Teredo, ISATAP, discard,
 * IPv4-mapped/compatible/translated IPv6, `.localhost`/`.local`/`.internal`, and cloud metadata hosts).
 */
export function isRestrictedHost(rawHost: string): boolean {
  const host = normalizeHostForSsrf(rawHost);
  if (!host || RESTRICTED_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (isCloudMetadataHost(host)) return true;
  const v4 = parseIpv4AnyForm(host);
  if (v4) {
    return isPrivateIpv4(v4[0], v4[1], v4[2]);
  }
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) return true; // fail closed on unparseable IPv6 literal
    const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) return true;
    // RFC 8215 local-use NAT64 prefix (64:ff9b:1::/48) is private/local-use
    if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true;
    const isIpv4Compatible = allZeroPrefix6 && (h[6] !== 0 || h[7]! > 1);
    const isIpv4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
    const isIpv4Translated = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (isIpv4Compatible || isIpv4Mapped || isIpv4Translated || isNat64) {
      return isPrivateIpv4((h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff);
    }
    if (h[0] === 0x2002) {
      return isPrivateIpv4((h[1]! >> 8) & 0xff, h[1]! & 0xff, (h[2]! >> 8) & 0xff);
    }
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true; // 100::/64 discard
    if (h[0] === 0x2001 && h[1] === 0x0000) return true; // 2001:0000::/32 Teredo
    if (h[5] === 0x5efe) return true; // ISATAP embedded IPv4
    if ((h[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA (includes fd00:ec2::254)
    if ((h[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 deprecated site-local
    if ((h[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  }
  return false;
}

/** An address that GoodVibes does not connect to. The message is for the person and the agent, and says why. */
export class BlockedAddressError extends Error {}

const withoutBrackets = (host: string): string => host.replace(/^\[|\]$/g, '');

/** Clouds hand out passwords and keys at this address, so GoodVibes never connects to it, whoever entered it. */
export class CloudAddressError extends BlockedAddressError {
  /** `leadsTo` is where the name `host` leads, and `label` says which address it is, as for `assertSafeServiceBaseUrl`. */
  constructor(host: string, leadsTo?: string, label?: string) {
    const never = leadsTo === undefined ? `GoodVibes never connects to ${withoutBrackets(host)}` : `${host} leads to ${leadsTo}. GoodVibes never connects there`;
    super(`${never}, because clouds keep passwords and keys for their computers at addresses like this one.${label ? ` Check ${label}.` : ''}`);
  }
}

/** What a host that `isRestrictedHost` finds is, within a sentence. */
function whatItIs(address: string): string {
  const host = normalizeHostForSsrf(address);
  const parts = host.includes(':') ? parseIpv6Hextets(host) : null;
  const isMappedIpv4 = parts !== null && parts[5] === 0xffff && parts.slice(0, 5).every((part) => part === 0);
  const [a = -1, b = -1] = (isMappedIpv4 ? [parts[6]! >> 8, parts[6]! & 0xff] : parseIpv4AnyForm(host)) ?? [];
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || a === 127) return 'this computer';
  const isPrivate = host.endsWith('.local') || host.endsWith('.internal')
    || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
    || (parts !== null && ((parts[0]! & 0xfe00) === 0xfc00 || (parts[0]! & 0xff80) === 0xfe80));
  return isPrivate ? 'in a private network' : 'not an address on the internet';
}

/** For what goes only to the internet, when `isRestrictedHost` finds the host, or where its name leads. */
export function onlyToTheInternet(host: string, leadsTo?: string): BlockedAddressError {
  if (isCloudMetadataHost(leadsTo ?? host)) return new CloudAddressError(host, leadsTo);
  const what = leadsTo === undefined ? `${withoutBrackets(host)} is` : `${host} leads to ${leadsTo}, which is`;
  return new BlockedAddressError(`${what} ${whatItIs(leadsTo ?? host)}. Only addresses on the internet can be used here.`);
}

export function assertSafePublicHttpUrl(raw: string): URL {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BlockedAddressError(`The address has to begin with http:// or https:// instead of ${parsed.protocol}.`);
  }
  if (parsed.username || parsed.password) {
    throw new BlockedAddressError('The address has a user name or password in it. Leave them out.');
  }
  if (isRestrictedHost(parsed.hostname)) throw onlyToTheInternet(parsed.hostname);
  return parsed;
}

export function assertSafePublicHttpsUrl(raw: string): URL {
  const parsed = assertSafePublicHttpUrl(raw);
  if (parsed.protocol !== 'https:') {
    throw new BlockedAddressError('The address has to begin with https:// because what goes over http:// can be read on the way.');
  }
  return parsed;
}

/**
 * Validate an operator-configured service base URL (e.g. Home Assistant, GitLab, Forgejo,
 * Jira, Linear, Cloudflare, Cluster node, Peer link, Voice provider): requires http/https,
 * rejects embedded credentials, optionally rejects query/hash, and blocks cloud metadata hosts.
 *
 * `label` names the address in the messages, within a sentence: `the address of GitLab`, or the setting it stands in.
 */
export function assertSafeServiceBaseUrl(
  raw: string,
  label: string,
  options?: { readonly allowQuery?: boolean | undefined; readonly preserveTrailingSlash?: boolean | undefined },
): string {
  const trimmed = raw.trim();
  const refusal = (what: string): BlockedAddressError => new BlockedAddressError(`${label.replace(/^the /, 'The ')} ${what}`);
  if (!trimmed) throw refusal('is empty.');
  if (!URL.canParse(trimmed)) throw refusal('can\'t be read. Write it like https://example.com.');
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw refusal(`has to begin with http:// or https:// instead of ${parsed.protocol}.`);
  }
  if (parsed.username || parsed.password) throw refusal('has a user name or password in it. Leave them out.');
  if (!options?.allowQuery && (parsed.search || parsed.hash)) throw refusal('has a ? or # in it. Leave it out with everything behind it.');
  if (isCloudMetadataHost(parsed.hostname)) throw new CloudAddressError(parsed.hostname, undefined, label);
  if (options?.allowQuery) {
    const path = options.preserveTrailingSlash ? parsed.pathname : parsed.pathname.replace(/\/$/, '');
    return `${parsed.origin}${path}${parsed.search}`;
  }
  if (options?.preserveTrailingSlash) return `${parsed.origin}${parsed.pathname}`;
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

export type DnsLookupFn = (hostname: string, signal?: AbortSignal) => Promise<FoundAddresses>;

const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

export interface ResolvedDestination {
  readonly url: URL;
  readonly addresses: readonly string[];
}

/**
 * For an address that is only saved. Its server may be off, or this computer offline, where a lookup can take half a
 * minute to fail. Whoever connects to the address looks the name up again and checks where it leads.
 */
export const ONLY_TO_SAVE = {
  dnsLookupFn: (host: string) => lookUpName(host, AbortSignal.timeout(2_000)),
  allowUnresolvedDns: true,
} as const;

/**
 * Validate an operator-configured service base URL AND resolve DNS (fail-closed)
 * so hostnames resolving to cloud metadata IPs (`169.254.169.254`, `fd00:ec2::254`,
 * `100.100.100.200`) are blocked while legitimate LAN/loopback service endpoints remain allowed.
 *
 * Fail-closed: if DNS resolution fails or yields zero addresses for a non-IP hostname
 * (except loopback `localhost` which resolves locally), throws instead of failing open.
 */
export async function resolveSafeServiceDestination(
  raw: string,
  label: string,
  options?: {
    readonly allowQuery?: boolean | undefined;
    readonly preserveTrailingSlash?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly allowUnresolvedDns?: boolean | undefined;
    /** Ends the waiting for the name at once. */
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ResolvedDestination> {
  const normalized = assertSafeServiceBaseUrl(raw, label, options);
  const parsed = new URL(normalized);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (IP_LITERAL_RE.test(host)) {
    return { url: parsed, addresses: [host] };
  }
  if (host === 'localhost') {
    return { url: parsed, addresses: ['127.0.0.1', '::1'] };
  }
  const lookupFn = options?.dnsLookupFn ?? lookUpName;
  let records: FoundAddresses;
  try {
    records = await withinLimit(lookupFn(host, options?.signal), options?.signal);
  } catch (err) {
    if (options?.signal?.aborted) throw abortReason(options.signal);
    if (options?.allowUnresolvedDns) return { url: parsed, addresses: [] };
    const failure = inWords(err, parsed, true);
    throw failure instanceof NoAnswerError
      ? failure
      : new Error(`The name ${host} could not be looked up: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  if (records.length === 0) {
    if (options?.allowUnresolvedDns) return { url: parsed, addresses: [] };
    throw new NoAnswerError(parsed, 'ENODATA', undefined, true);
  }
  const addresses: string[] = [];
  for (const rec of records) {
    if (isCloudMetadataHost(rec.address)) throw new CloudAddressError(host, rec.address, label);
    addresses.push(rec.address);
  }
  return { url: parsed, addresses };
}

/** Whether it leads to this computer or the network at home, with every address that was found for it. */
export const isAtHome = ({ url, addresses }: ResolvedDestination): boolean =>
  (addresses.length > 0 ? addresses : [url.hostname]).every((host) => isRestrictedHost(host) && !isCloudMetadataHost(host));

/**
 * The server on the internet that an address about to be saved leads to without encryption, as far as its name can be
 * looked up now. Whoever connects to the address checks that again.
 */
export async function openlyOnInternet(address: string, label: string, dnsLookupFn?: DnsLookupFn): Promise<string | undefined> {
  if (!/^\s*http:/i.test(address)) return undefined;
  const dest = await resolveSafeServiceDestination(address, label, { allowQuery: true, ...ONLY_TO_SAVE, ...(dnsLookupFn ? { dnsLookupFn } : {}) });
  return dest.addresses.length > 0 && !isAtHome(dest) ? dest.url.hostname : undefined;
}

export async function assertSafeServiceBaseUrlResolved(
  raw: string,
  label: string,
  options?: {
    readonly allowQuery?: boolean | undefined;
    readonly preserveTrailingSlash?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly allowUnresolvedDns?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<string> {
  const normalized = assertSafeServiceBaseUrl(raw, label, options);
  // Preserve compatibility when tests inject an explicit custom `dnsLookupFn` returning `[]` ONLY
  // if caller explicitly opted in via `allowUnresolvedDns`, otherwise fail closed!
  await resolveSafeServiceDestination(raw, label, options);
  return normalized;
}

export async function readBoundedTextStream(resp: Response, maxBytes: number): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (!resp.body) return { text: '', truncated: false };
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength <= maxBytes) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        const rem = maxBytes - total;
        if (rem > 0) {
          chunks.push(value.subarray(0, rem));
          total += rem;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  return { text: new TextDecoder().decode(combined), truncated };
}

/** A body is larger than its reader takes. */
export class TooLargeError extends Error {}

/** The pieces of a body. When much of it is there already, the thread is free in between. */
export async function* boundedPieces(resp: Response, maxBytes: number, label: string): AsyncGenerator<Uint8Array> {
  if (!resp.body) return;
  const reader = resp.body.getReader();
  const pace = new Pace();
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new TooLargeError(`${label} is too large: more than ${fileSizeText(maxBytes)}.`);
      }
      yield value;
      if (pace.isDue()) await pace.rest();
    }
  } finally {
    reader.releaseLock();
  }
}

/** Read raw response bytes strictly bounded to `maxBytes`, throwing if exceeded. */
export async function readBoundedBytesStrict(resp: Response, maxBytes: number, label = 'The answer'): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const piece of boundedPieces(resp, maxBytes, label)) {
    chunks.push(piece);
    total += piece.byteLength;
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return combined;
}

/** Read a response body strictly bounded to `maxBytes`, throwing if exceeded. */
export async function readBoundedTextStrict(resp: Response, maxBytes: number, label = 'The answer'): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const piece of boundedPieces(resp, maxBytes, label)) text += decoder.decode(piece, { stream: true });
  return text + decoder.decode();
}

/** An answer came, and it is not the data that was asked for, or not all of it. */
export class UnreadableAnswerError extends Error {
  /** The message without what to do. */
  readonly what: string;
  /** It is a web page, so it probably comes from something in front of `who` that has kept the request. */
  readonly isPage: boolean;

  /** `text` is what `who` sent. */
  constructor(who: string, text: string) {
    const isPage = /^\s*</.test(text);
    const why = isPage ? 'it is a web page' : text.trim() ? 'only a part of it came, or it is something else' : 'there is nothing in it';
    const what = sentUnreadable(who, why);
    super(`${what} Try again later${isPage ? ', or check the address if you entered one' : ''}.`);
    this.what = what;
    this.isPage = isPage;
  }
}

/** The JSON that `who` answered with, which has to say something: a list, or what was made. An empty answer can't be read then. */
export function jsonOfNeededAnswer(text: string, who: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UnreadableAnswerError(who, text);
  }
}

/** The JSON that `who` answered with. Of an empty answer it is an object with nothing in it. */
export const jsonOfAnswer = (text: string, who: string): unknown => (text.trim() ? jsonOfNeededAnswer(text, who) : {});

/** Read and parse the JSON that `who` answers with, strictly bounded to `maxBytes`. */
export async function readBoundedJsonStrict(resp: Response, maxBytes: number, who: string): Promise<unknown> {
  return jsonOfAnswer(await readBoundedTextStrict(resp, maxBytes, `The answer of ${who}`), who);
}

/** The same with `jsonOfNeededAnswer`. */
export async function readNeededJson(resp: Response, maxBytes: number, who: string): Promise<unknown> {
  return jsonOfNeededAnswer(await readBoundedTextStrict(resp, maxBytes, `The answer of ${who}`), who);
}

/**
 * Verify a URL is a public HTTP/HTTPS target AND resolve DNS (fail-closed)
 * returning both the parsed URL and its verified IP addresses for pinned connection establishment.
 * `allowUnresolvedDns` is for saving an address, or for one that a proxy connects to, never for connecting to it from here. `signal` ends the waiting at once.
 */
export async function resolveSafePublicDestination(
  raw: string,
  lookupFn: DnsLookupFn = lookUpName,
  options?: {
    readonly requireHttps?: boolean | undefined;
    readonly allowUnresolvedDns?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<ResolvedDestination> {
  const parsed = options?.requireHttps ? assertSafePublicHttpsUrl(raw) : assertSafePublicHttpUrl(raw);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (IP_LITERAL_RE.test(host)) {
    return { url: parsed, addresses: [host] };
  }
  const records = await withinLimit(lookupFn(host, options?.signal), options?.signal).catch((err: unknown) => {
    if (options?.signal?.aborted) throw abortReason(options.signal);
    if (options?.allowUnresolvedDns) return [];
    throw inWords(err, parsed, true);
  });
  if (records.length === 0) {
    if (options?.allowUnresolvedDns) return { url: parsed, addresses: [] };
    throw new NoAnswerError(parsed, 'ENODATA', undefined, true);
  }
  const addresses: string[] = [];
  for (const rec of records) {
    if (isRestrictedHost(rec.address)) throw onlyToTheInternet(host, rec.address);
    addresses.push(rec.address);
  }
  return { url: parsed, addresses };
}

/**
 * Verify a URL is a public HTTP/HTTPS target AND resolve DNS (fail-closed)
 * so DNS-rebinding/nip.io hostnames pointing to loopback/RFC1918/cloud metadata are blocked.
 */
export async function assertSafePublicHttpUrlResolved(
  raw: string,
  lookupFn: DnsLookupFn = lookUpName,
): Promise<URL> {
  const dest = await resolveSafePublicDestination(raw, lookupFn);
  return dest.url;
}

export async function assertSafePublicHttpsUrlResolved(
  raw: string,
  lookupFn: DnsLookupFn = lookUpName,
  options?: { readonly allowUnresolvedDns?: boolean | undefined; readonly signal?: AbortSignal | undefined },
): Promise<URL> {
  const dest = await resolveSafePublicDestination(raw, lookupFn, { requireHttps: true, ...options });
  return dest.url;
}

function stripSensitiveHeadersForCrossOrigin(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!CROSS_ORIGIN_SAFE_HEADERS.has(lower)) continue;
    out[k] = v;
  }
  return out;
}

export interface PinnedRequestInit {
  readonly method?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly body?: Uint8Array | string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** For a request that waits as long as it takes: it ends when the other side is gone without having said so. */
  readonly isOpenEnded?: boolean | undefined;
  /** Asks for a compressed answer, which a slow line carries several times as fast, and unpacks it. */
  readonly isPacked?: boolean | undefined;
  /** For many requests one after the other: they go over one connection, which a line with a long way needs time to open. */
  readonly keepsConnection?: boolean | undefined;
}

/** No answer came, or not all of it. The sentence is for the person; whatever decides goes by `code`. */
export class NoAnswerError extends Error {
  constructor(
    address: URL,
    readonly code: string,
    cause: unknown,
    /** It got no further than looking the name up. */
    readonly isLookup = false,
  ) {
    super(whyNoAnswer(code, address, isLookup), cause === undefined ? undefined : { cause });
  }
}

/** An error of the connection in words. One without a code of its own, as when the request was stopped, stays as it is. */
export function inWords(err: unknown, address: URL, isLookup = false): unknown {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  return typeof code === 'string' && !(err instanceof NoAnswerError) ? new NoAnswerError(address, code, err, isLookup) : err;
}

const LOOK_FOR_CONNECTION_MS = 30_000;

function proxyPort(isHttps: boolean): number | undefined {
  const proxy = isHttps ? process.env['https_proxy'] || process.env['HTTPS_PROXY'] : process.env['http_proxy'] || process.env['HTTP_PROXY'];
  if (!proxy || !URL.canParse(proxy)) return undefined;
  const { port, protocol } = new URL(proxy);
  return Number(port) || (protocol === 'https:' ? 443 : 80);
}

/** Has the system check the connection once it has been open for a while. Ends with the function it gives back. */
function keepChecked(address: string, port: number, isHttps: boolean): () => void {
  const timer = setInterval(() => {
    if (checkConnectionsTo(address, port, proxyPort(isHttps))) clearInterval(timer);
  }, LOOK_FOR_CONNECTION_MS);
  unrefTimer(timer);
  return () => clearInterval(timer);
}

/**
 * Perform a single HTTP/HTTPS request pinned to a pre-validated IP address using `node:http`/`node:https`
 * while preserving the original `Host` header, TLS SNI (`servername`), and certificate hostname verification,
 * eliminating DNS-rebinding TOCTOU windows.
 */
export function pinnedHttpRequest(targetUrl: URL, pinnedAddress: string, init?: PinnedRequestInit): Promise<Response> {
  const isHttps = targetUrl.protocol === 'https:';
  const family = pinnedAddress.includes(':') ? 6 : 4;
  const hostname = targetUrl.hostname.replace(/^\[|\]$/g, '');
  const port = targetUrl.port ? Number.parseInt(targetUrl.port, 10) : isHttps ? 443 : 80;
  const path = `${targetUrl.pathname}${targetUrl.search}`;

  const headers: Record<string, string> = { ...(init?.headers ?? {}) };
  const isGiven = (name: string): boolean => Object.keys(headers).some((k) => k.toLowerCase() === name);
  if (!isGiven('host')) headers['host'] = targetUrl.host;
  if (init?.isPacked) {
    headers['accept-encoding'] = 'gzip';
    // Google packs an answer only for a program that also has the word in its name.
    if (!isGiven('user-agent')) headers['user-agent'] = `GoodVibes/${GOODVIBES_VERSION} (gzip)`;
  }

  const lookup: NonNullable<http.RequestOptions['lookup']> = (
    _host,
    opts,
    cb,
  ): void => {
    const allRequested = typeof opts === 'object' && opts !== null && opts.all === true;
    if (allRequested) {
      cb(null, [{ address: pinnedAddress, family }]);
    } else {
      cb(null, pinnedAddress, family);
    }
  };

  return new Promise<Response>((resolve, reject) => {
    const signal = init?.signal;
    const makeAbortError = (): Error => abortReason(signal);
    if (signal?.aborted) {
      reject(makeAbortError());
      return;
    }
    if (signal) keepRunning(signal);
    let settled = false;
    const settleResolve = (resp: Response): void => {
      if (settled) return;
      settled = true;
      resolve(resp);
    };
    const settleReject = (err: unknown): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
    let streamClosed = false;
    let activeRes: http.IncomingMessage | null = null;
    const endChecks = init?.isOpenEnded ? keepChecked(pinnedAddress, port, isHttps) : undefined;
    const onAbort = (): void => {
      endChecks?.();
      const abortErr = makeAbortError();
      if (streamController && !streamClosed) {
        streamClosed = true;
        try {
          streamController.error(abortErr);
        } catch {
          // stream already closed/errored
        }
      }
      if (activeRes) {
        activeRes.destroy(abortErr);
      }
      req.destroy(abortErr);
      settleReject(abortErr);
    };
    const cleanupAbort = (): void => {
      endChecks?.();
      init?.signal?.removeEventListener('abort', onAbort);
    };

    const reqOpts: http.RequestOptions & https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname,
      port,
      path,
      method: init?.method ?? 'GET',
      headers,
      ...(init?.keepsConnection ? {} : { agent: false }),
      lookup,
      ...(isHttps ? { servername: IP_LITERAL_RE.test(hostname) ? undefined : hostname } : {}),
    };

    const req = (isHttps ? https : http).request(reqOpts, (res) => {
      activeRes = res;
      try {
        const status = res.statusCode ?? 500;
        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, item);
          } else {
            respHeaders.set(k, v);
          }
        }
        if (status === 204 || status === 205 || status === 304) {
          cleanupAbort();
          res.on('error', () => {});
          res.resume();
          settleResolve(new Response(null, { status, headers: respHeaders }));
          return;
        }
        let content: Readable = res;
        let unpacker: Gunzip | undefined;
        if (init?.isPacked && /^(?:x-)?gzip$/i.test(respHeaders.get('content-encoding') ?? '')) {
          unpacker = createGunzip();
          content = pipeline(res, unpacker, () => { /* the stream below hears of it */ });
          respHeaders.delete('content-encoding');
          respHeaders.delete('content-length');
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            if (init?.signal?.aborted) {
              streamClosed = true;
              controller.error(makeAbortError());
              res.destroy();
              return;
            }
            content.on('data', (chunk: Buffer | Uint8Array) => {
              if (streamClosed) return;
              controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
              if ((controller.desiredSize ?? 0) <= 0) {
                content.pause();
              }
            });
            content.on('end', () => {
              cleanupAbort();
              if (streamClosed) return;
              streamClosed = true;
              if (init?.signal?.aborted) {
                controller.error(makeAbortError());
              } else {
                controller.close();
              }
            });
            content.on('close', () => {
              cleanupAbort();
              if (streamClosed) return;
              streamClosed = true;
              if (init?.signal?.aborted) {
                controller.error(makeAbortError());
              } else if (!res.complete) {
                controller.error(new NoAnswerError(targetUrl, 'ECONNRESET', undefined));
              } else {
                controller.close();
              }
            });
            content.on('error', (err) => {
              cleanupAbort();
              if (streamClosed) return;
              streamClosed = true;
              if (init?.signal?.aborted) controller.error(makeAbortError());
              else if (content === res) controller.error(inWords(err, targetUrl));
              // An answer without content, as to HEAD, says all the same how the content would be packed.
              else if (res.complete && unpacker?.bytesWritten === 0) controller.close();
              else controller.error('code' in err && String(err.code).startsWith('Z_')
                ? new Error(`${targetUrl.hostname} sent a compressed answer that is damaged`, { cause: err })
                : new NoAnswerError(targetUrl, 'ECONNRESET', err));
            });
          },
          pull() {
            if (!streamClosed) content.resume();
          },
          cancel() {
            streamClosed = true;
            cleanupAbort();
            content.destroy();
            res.destroy();
          },
        });
        settleResolve(new Response(stream, { status, headers: respHeaders }));
      } catch (err) {
        cleanupAbort();
        res.destroy();
        settleReject(err);
      }
    });

    req.on('error', (err) => {
      cleanupAbort();
      settleReject(signal?.aborted ? makeAbortError() : inWords(err, targetUrl));
    });

    if (init?.signal) {
      if (init.signal.aborted) {
        onAbort();
        return;
      }
      init.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (init?.body !== undefined) {
      sayWhatArrives(takingAt(pinnedAddress, port, proxyPort(isHttps)));
      req.write(init.body);
    }
    req.end();
  });
}

/** The request ended with this error before anything of it can have arrived. */
export function wasNeverSent(err: unknown): boolean {
  if (err instanceof NoAnswerError && err.isLookup) return true;
  return err instanceof Error && 'code' in err && typeof err.code === 'string' && isNeverSentCode(err.code);
}

/** The connection stood, and then was reset, closed, or given up by the system because nothing answered on the other side. */
export function wasConnectionLost(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ECONNRESET';
}

/** This computer has no way to an address, as to those of IPv6 in a network without it. */
const NO_WAY_THERE: ReadonlySet<string> = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'FailedToOpenSocket']);

/** Tries the addresses of a host in order, on to the next one while the error allows it. */
export async function overAnyAddress<T>(
  targetUrl: URL,
  addresses: readonly string[],
  signal: AbortSignal | undefined,
  mayGoOn: (err: unknown) => boolean,
  work: (address: string) => Promise<T>,
): Promise<T> {
  if (addresses.length === 0) {
    throw new Error(`No validated IP addresses available for "${targetUrl.hostname}"`);
  }
  let lastErr: unknown;
  for (const addr of addresses) {
    if (signal?.aborted) throw abortReason(signal);
    try {
      return await work(addr);
    } catch (err) {
      // What came from an address that could be reached says more.
      if (lastErr === undefined || !(err instanceof NoAnswerError && NO_WAY_THERE.has(err.code))) lastErr = err;
      if (signal?.aborted || !mayGoOn(err)) throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`All resolved addresses failed for "${targetUrl.hostname}"`);
}

/**
 * Tries the addresses of a host in order. What could do something twice only goes on to the next one while
 * nothing of it can have arrived; reading does so after any failure.
 */
export async function pinnedHttpRequestAnyAddress(
  targetUrl: URL,
  addresses: readonly string[],
  init?: PinnedRequestInit,
): Promise<Response> {
  const onlyReads = ['GET', 'HEAD'].includes((init?.method ?? 'GET').toUpperCase());
  return overAnyAddress(targetUrl, addresses, init?.signal, (err) => onlyReads || wasNeverSent(err), (addr) => pinnedHttpRequest(targetUrl, addr, init));
}

interface SafePublicOptions {
  readonly signal: AbortSignal;
  readonly headers?: Record<string, string> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly requireHttps?: boolean | undefined;
  /** The user entered the address, so it can be at home, where it needs no encryption. The internet can't send there. */
  readonly mayBeAtHome?: boolean | undefined;
  readonly isOpenEnded?: boolean | undefined;
  readonly isPacked?: boolean | undefined;
  /**
   * Hears of each address that answers, before anything is made of the answer. From then on an error can hold words of a
   * server, as in the address that it leads to.
   */
  readonly onAnswer?: ((url: string) => void) | undefined;
}

/** As many as browsers follow. */
const MOST_REDIRECTS = 20;

/** Servers send from one address to the next without an end. */
export class RedirectLoopError extends Error {}

interface OpenedPublic {
  /** Where the answer comes from in the end. */
  readonly url: string;
  /** Its body is not read yet. */
  readonly response: Response;
  /** The address to ask at from now on, when the server says that the one that was asked for has moved there for good. */
  readonly movedTo?: string | undefined;
}

/**
 * Perform an SSRF-safe HTTP request with fail-closed DNS IP verification, IP-pinned sockets
 * (when using the real transport), manual redirect re-validation, cross-origin credential stripping
 * and redirect loop detection.
 */
export async function openSafePublic(rawUrl: string, options: SafePublicOptions): Promise<OpenedPublic> {
  const { signal } = options;
  const fetchFn = options.fetchImpl ?? fetch;
  const usePinnedRealSocket = fetchFn === fetch;

  const resolveDest = async (target: string, mayBeAtHome: boolean): Promise<ResolvedDestination> => {
    if (mayBeAtHome) {
      const asEntered = { allowQuery: true, preserveTrailingSlash: true } as const;
      const dest = options.dnsLookupFn || usePinnedRealSocket
        ? await resolveSafeServiceDestination(target, 'the address', { ...asEntered, dnsLookupFn: options.dnsLookupFn, signal })
        : { url: new URL(assertSafeServiceBaseUrl(target, 'the address', asEntered)), addresses: [] };
      if (options.requireHttps && dest.url.protocol !== 'https:' && !isAtHome(dest)) {
        throw new BlockedAddressError(`The address has to begin with https:// because ${dest.url.hostname} is on the internet.`);
      }
      return dest;
    }
    if (options.dnsLookupFn) {
      return resolveSafePublicDestination(target, options.dnsLookupFn, { requireHttps: options.requireHttps, signal });
    }
    if (!usePinnedRealSocket) {
      const parsed = options.requireHttps ? assertSafePublicHttpsUrl(target) : assertSafePublicHttpUrl(target);
      return { url: parsed, addresses: [] };
    }
    return resolveSafePublicDestination(target, undefined, { requireHttps: options.requireHttps, signal });
  };

  let current = await resolveDest(rawUrl, options.mayBeAtHome === true);
  const initialOrigin = current.url.origin;
  const visited = new Set<string>([current.url.toString()]);
  let activeHeaders: Record<string, string> = { ...(options.isPacked ? {} : { 'user-agent': `GoodVibes/${GOODVIBES_VERSION}` }), ...options.headers };
  let movedTo: string | undefined;
  let isForGood = true;

  for (let hop = 0; hop <= MOST_REDIRECTS; hop += 1) {
    const { url, addresses } = current;
    const resp = usePinnedRealSocket && addresses.length > 0
      ? await pinnedHttpRequestAnyAddress(url, addresses, {
          method: 'GET',
          headers: activeHeaders,
          signal,
          isOpenEnded: options.isOpenEnded,
          isPacked: options.isPacked,
        })
      : await fetchFn(url.toString(), {
          method: 'GET',
          redirect: 'manual',
          headers: activeHeaders,
          signal,
        });
    options.onAnswer?.(url.toString());

    if (EGRESS_REDIRECT_STATUSES.has(resp.status)) {
      const location = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!location) return { url: url.toString(), response: new Response(null, { status: resp.status, headers: resp.headers }) };
      const next = await resolveDest(new URL(location, url).toString(), options.mayBeAtHome === true && isAtHome(current)).catch((err: unknown) => {
        throw err instanceof BlockedAddressError ? new BlockedAddressError(`${url.hostname} sends on to another address. ${err.message}`, { cause: err }) : err;
      });
      const nextKey = next.url.toString();
      if (visited.has(nextKey)) {
        throw new RedirectLoopError(`${url.hostname} sends back to ${nextKey}, where GoodVibes was already, so no page comes.`);
      }
      isForGood &&= resp.status === 301 || resp.status === 308;
      if (isForGood) movedTo = nextKey;
      if (next.url.origin !== initialOrigin) {
        activeHeaders = stripSensitiveHeadersForCrossOrigin(activeHeaders);
      }
      visited.add(nextKey);
      current = next;
      continue;
    }

    return { url: url.toString(), response: resp, movedTo };
  }
  throw new RedirectLoopError(`${current.url.hostname} sends from one address on to the next, and no page came after ${MOST_REDIRECTS} of them.`);
}

export type PinnedHttpsFetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface PinnedHttpsFetchOptions {
  readonly method?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly body?: Uint8Array | string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly fetchImpl?: PinnedHttpsFetchImpl | undefined;
}

/**
 * Perform a strict HTTPS-only, DNS-pinned request with fail-closed SSRF validation
 * and zero automatic redirect following (preventing credential leakage on 3xx responses).
 */
export async function pinnedHttpsFetch(
  rawUrl: string,
  options?: PinnedHttpsFetchOptions,
): Promise<Response> {
  const fetchFn: PinnedHttpsFetchImpl = options?.fetchImpl ?? fetch;
  const usePinnedRealSocket = options?.fetchImpl === undefined;
  const signal = options?.signal;
  const dest: ResolvedDestination = options?.dnsLookupFn || usePinnedRealSocket
    ? await resolveSafePublicDestination(rawUrl, options?.dnsLookupFn, { requireHttps: true, signal })
    : { url: assertSafePublicHttpsUrl(rawUrl), addresses: [] };

  const fetchBody: BodyInit | undefined =
    options?.body === undefined
      ? undefined
      : typeof options.body === 'string'
        ? options.body
        : new Uint8Array(options.body);
  const resp = usePinnedRealSocket && dest.addresses.length > 0
    ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
        method: options?.method ?? 'GET',
        headers: options?.headers,
        body: options?.body,
        signal,
      })
    : await fetchFn(dest.url.toString(), {
        method: options?.method ?? 'GET',
        redirect: 'manual',
        ...(options?.headers !== undefined ? { headers: options.headers } : {}),
        ...(fetchBody !== undefined ? { body: fetchBody } : {}),
        ...(signal ? { signal } : {}),
      });

  if (EGRESS_REDIRECT_STATUSES.has(resp.status)) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`${dest.url.hostname} sends on to another address (HTTP ${resp.status}). GoodVibes does not follow it there.`);
  }
  return resp;
}
