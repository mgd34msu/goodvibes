import { lookup as dnsLookup } from 'node:dns/promises';

const RESTRICTED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '0.0.0.0',
  '100.100.100.200',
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

function parseIpv6Hextets(host: string): number[] | null {
  const parts = host.split('::');
  if (parts.length > 2) return null;
  const parseSide = (s: string): number[] | null => {
    if (!s) return [];
    const tokens = s.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]!;
      if (tok.includes('.') && i === tokens.length - 1) {
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tok);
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
  const left = parseSide(parts[0] ?? '');
  const right = parts.length === 2 ? parseSide(parts[1] ?? '') : [];
  if (!left || !right) return null;
  if (parts.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Canonical cloud-metadata endpoint detector for the entire GoodVibes monorepo.
 * Blocks AWS/GCP/Azure `169.254.169.254`, Alibaba `100.100.100.200`, AWS IPv6 `fd00:ec2::254`,
 * GCP `metadata.google.internal` / `metadata.goog`, and IPv6-embedded/NAT64/6to4 forms.
 */
export function isCloudMetadataHost(rawHost: string): boolean {
  const host = normalizeHostForSsrf(rawHost);
  if (
    host === '169.254.169.254'
    || host.startsWith('169.254.')
    || host.includes('169.254.')
    || host.includes('a9fe:')
    || host === '100.100.100.200'
    || host.includes('6464:64c8')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'fd00:ec2::254'
  ) {
    return true;
  }
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) return true; // fail closed on unparseable IPv6
    // AWS IPv6 IMDS fd00:ec2::254 in any non-canonical representation
    if (h[0] === 0xfd00 && h[1] === 0x0ec2 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 0x0254) {
      return true;
    }
    const isEmbeddedV4 =
      (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && (h[5] === 0 || h[5] === 0xffff))
      || (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0)
      || (h[0] === 0x0064 && h[1] === 0xff9b && (h[2] === 0 || h[2] === 0x0001) && h[3] === 0 && h[4] === 0 && h[5] === 0);
    if (isEmbeddedV4) {
      const a = (h[6]! >> 8) & 0xff;
      const b = h[6]! & 0xff;
      const c = (h[7]! >> 8) & 0xff;
      const d = h[7]! & 0xff;
      if ((a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200)) return true;
    }
    if (h[0] === 0x2002) {
      const a = (h[1]! >> 8) & 0xff;
      const b = h[1]! & 0xff;
      const c = (h[2]! >> 8) & 0xff;
      const d = h[2]! & 0xff;
      if ((a === 169 && b === 254) || (a === 100 && b === 100 && c === 100 && d === 200)) return true;
    }
  }
  return false;
}

/**
 * Canonical SSRF host validator for the entire GoodVibes monorepo.
 * Uses full IPv4 and IPv6 hextet parsing (blocking loopback, RFC1918, CGNAT, multicast,
 * link-local, site-local, ULA, NAT64, 6to4, Teredo, ISATAP, discard, IPv4-mapped/compatible/translated IPv6,
 * `.localhost`/`.local`/`.internal`, and cloud metadata hosts).
 */
export function isRestrictedHost(rawHost: string): boolean {
  const host = normalizeHostForSsrf(rawHost);
  if (!host || RESTRICTED_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  if (isCloudMetadataHost(host)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const octets = m.slice(1).map((n) => Number.parseInt(n, 10));
    if (octets.some((o) => o > 255)) return true;
    return isPrivateIpv4(octets[0]!, octets[1]!, octets[2]!);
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

export function assertSafePublicHttpUrl(raw: string): URL {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL scheme: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in fetch URL');
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked private or metadata host: ${parsed.hostname}`);
  }
  return parsed;
}

/**
 * Validate an operator-configured service base URL (e.g. Home Assistant, GitLab, Forgejo,
 * Jira, Linear, Cloudflare, Cluster node, Peer link, Voice provider): requires http/https,
 * rejects embedded credentials, optionally rejects query/hash, and blocks cloud metadata hosts.
 */
export function assertSafeServiceBaseUrl(
  raw: string,
  label: string,
  options?: { readonly allowQuery?: boolean | undefined; readonly preserveTrailingSlash?: boolean | undefined },
): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Embedded credentials are not allowed in ${label}`);
  }
  if (!options?.allowQuery && (parsed.search || parsed.hash)) {
    throw new Error(`Query parameters and fragments are not allowed in ${label}`);
  }
  if (isCloudMetadataHost(parsed.hostname)) {
    throw new Error(`Blocked cloud metadata host in ${label}: ${parsed.hostname}`);
  }
  if (options?.allowQuery) {
    const path = options.preserveTrailingSlash ? parsed.pathname : parsed.pathname.replace(/\/$/, '');
    return `${parsed.origin}${path}${parsed.search}`;
  }
  if (options?.preserveTrailingSlash) return `${parsed.origin}${parsed.pathname}`;
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

/**
 * Validate an operator-configured service base URL AND resolve DNS (when not an IP literal)
 * so hostnames resolving to cloud metadata IPs (`169.254.169.254`, `fd00:ec2::254`,
 * `100.100.100.200`) are blocked while legitimate LAN/loopback service endpoints remain allowed.
 */
export async function assertSafeServiceBaseUrlResolved(
  raw: string,
  label: string,
  options?: {
    readonly allowQuery?: boolean | undefined;
    readonly preserveTrailingSlash?: boolean | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<string> {
  const normalized = assertSafeServiceBaseUrl(raw, label, options);
  const parsed = new URL(normalized);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!IP_LITERAL_RE.test(host)) {
    const lookupFn = options?.dnsLookupFn ?? ((h: string) => dnsLookup(h, { all: true }));
    try {
      const records = await lookupFn(host);
      for (const rec of records) {
        if (isCloudMetadataHost(rec.address)) {
          throw new Error(`Blocked ${label} host "${host}" resolving to cloud metadata IP ${rec.address}`);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith(`Blocked ${label}`)) throw err;
      // Non-fatal if DNS is unavailable in offline test/local environments; the subsequent fetch will fail normally
    }
  }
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

/** Read raw response bytes strictly bounded to `maxBytes`, throwing if exceeded. */
export async function readBoundedBytesStrict(resp: Response, maxBytes: number, label = 'Response'): Promise<Uint8Array> {
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return combined;
}

/** Read a response body strictly bounded to `maxBytes`, throwing if exceeded. */
export async function readBoundedTextStrict(resp: Response, maxBytes: number, label = 'Response'): Promise<string> {
  const bytes = await readBoundedBytesStrict(resp, maxBytes, label);
  return bytes.byteLength === 0 ? '' : new TextDecoder().decode(bytes);
}

/** Read and parse a JSON response body strictly bounded to `maxBytes`. */
export async function readBoundedJsonStrict(resp: Response, maxBytes: number, label = 'Response'): Promise<unknown> {
  const text = await readBoundedTextStrict(resp, maxBytes, label);
  return text.trim() ? (JSON.parse(text) as unknown) : {};
}

export type DnsLookupFn = (hostname: string) => Promise<ReadonlyArray<{ readonly address: string }>>;

const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

/**
 * Verify a URL is a public HTTP/HTTPS target AND resolve DNS (when not an IP literal)
 * so DNS-rebinding/nip.io hostnames pointing to loopback/RFC1918/cloud metadata are blocked.
 */
export async function assertSafePublicHttpUrlResolved(
  raw: string,
  lookupFn: DnsLookupFn = (host) => dnsLookup(host, { all: true }),
): Promise<URL> {
  const parsed = assertSafePublicHttpUrl(raw);
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  if (!IP_LITERAL_RE.test(host)) {
    const records = await lookupFn(host);
    for (const rec of records) {
      if (isRestrictedHost(rec.address)) {
        throw new Error(`Blocked host "${host}" resolving to restricted IP ${rec.address}`);
      }
    }
  }
  return parsed;
}

/**
 * Perform an SSRF-safe HTTP fetch with DNS IP verification, manual redirect re-validation,
 * redirect loop detection (max 5 hops), and bounded body reading.
 */
export async function fetchSafePublicText(
  rawUrl: string,
  options?: {
    readonly signal?: AbortSignal | undefined;
    readonly maxBytes?: number | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<{ readonly status: number; readonly ok: boolean; readonly finalUrl: string; readonly text: string; readonly truncated: boolean }> {
  const fetchFn = options?.fetchImpl ?? fetch;
  const maxBytes = options?.maxBytes ?? 256 * 1024;
  const resolveUrl = async (target: string): Promise<URL> =>
    options?.dnsLookupFn
      ? assertSafePublicHttpUrlResolved(target, options.dnsLookupFn)
      : options?.fetchImpl && options.fetchImpl !== fetch
        ? assertSafePublicHttpUrl(target)
        : assertSafePublicHttpUrlResolved(target);

  let current = await resolveUrl(rawUrl);
  const visited = new Set<string>([current.toString()]);

  for (let hop = 0; hop <= 5; hop += 1) {
    const resp = await fetchFn(current.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: { 'user-agent': 'GoodVibes/4.0', ...(options?.headers ?? {}) },
      signal: options?.signal ?? AbortSignal.timeout(15_000),
    });

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get('location');
      await resp.body?.cancel().catch(() => {});
      if (!location) {
        return { status: resp.status, ok: false, finalUrl: current.toString(), text: '', truncated: false };
      }
      const next = await resolveUrl(new URL(location, current).toString());
      const nextKey = next.toString();
      if (visited.has(nextKey)) {
        throw new Error(`Redirect loop detected at ${nextKey}`);
      }
      visited.add(nextKey);
      current = next;
      continue;
    }

    const body = await readBoundedTextStream(resp, maxBytes);
    return {
      status: resp.status,
      ok: resp.ok,
      finalUrl: current.toString(),
      text: body.text,
      truncated: body.truncated,
    };
  }
  throw new Error('Too many HTTP redirects (max 5)');
}
