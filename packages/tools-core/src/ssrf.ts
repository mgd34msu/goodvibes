import { lookup as dnsLookup } from 'node:dns/promises';

const RESTRICTED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '0.0.0.0',
  '100.100.100.200',
]);

export function isCloudMetadataHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  return (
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
  );
}

export function isRestrictedHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || RESTRICTED_HOSTS.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const a = Number.parseInt(m[1]!, 10);
    const b = Number.parseInt(m[2]!, 10);
    const c = Number.parseInt(m[3]!, 10);
    return (
      a === 0
      || a === 10
      || a === 127
      || a >= 224
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 192 && b === 0 && c === 0)
      || (a === 198 && (b === 18 || b === 19))
      || (a === 100 && b >= 64 && b <= 127)
    );
  }
  if (host.includes(':')) {
    return (
      host === '::'
      || host === '::1'
      || host.startsWith('::ffff:')
      || host.startsWith('64:ff9b:')
      || host.startsWith('2002:')
      || host.startsWith('100::')
      || /^2001:0?(:|$)/i.test(host)
      || host.startsWith('fc')
      || host.startsWith('fd')
      || /^fe[89a-f][0-9a-f]:/i.test(host)
      || host.startsWith('ff')
      || host.includes(':5efe:')
      || host.includes('a9fe:')
      || host.includes('6464:64c8')
      || host.includes('169.254.')
      || /^::[0-9a-f]{1,4}(?::[0-9a-f]{1,4})?$/i.test(host)
    );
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
