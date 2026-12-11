import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';

export type BrowserFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  '0.0.0.0',
  '100.100.100.200',
]);
const IP_LITERAL_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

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
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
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

function isRestrictedHost(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // Dotted IPv4
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map((n) => Number.parseInt(n, 10));
    if (octets.some((o) => o > 255)) return true;
    return isPrivateIpv4(octets[0]!, octets[1]!, octets[2]!);
  }
  // IPv6 (full canonical hextet parsing including Teredo, ISATAP, discard, ULA, link-local, site-local, multicast)
  if (host.includes(':')) {
    const h = parseIpv6Hextets(host);
    if (!h) return true; // fail closed on unparseable IPv6 literal
    const allZeroPrefix6 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    const isLoopbackOrUnspec = allZeroPrefix6 && h[6] === 0 && (h[7] === 0 || h[7] === 1);
    if (isLoopbackOrUnspec) return true;
    // IPv4-compatible (::/96), IPv4-mapped (::ffff:0:0/96), IPv4-translated (::ffff:0:0:0/96), NAT64 (64:ff9b::/96)
    const isIpv4Compatible = allZeroPrefix6 && (h[6] !== 0 || h[7]! > 1);
    const isIpv4Mapped = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff;
    const isIpv4Translated = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0;
    const isNat64 = h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0;
    if (isIpv4Compatible || isIpv4Mapped || isIpv4Translated || isNat64) {
      return isPrivateIpv4((h[6]! >> 8) & 0xff, h[6]! & 0xff, (h[7]! >> 8) & 0xff);
    }
    // 6to4 (2002::/16) embeds IPv4 in h[1], h[2]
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

/** Network guard lifted from v3: blocks non-HTTP(S) schemes, embedded credentials, and loopback/private/metadata SSRF targets. */
export function assertSafeBrowserUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Blocked unsafe browser URL scheme: ${parsed.protocol}`);
  }
  if (isRestrictedHost(parsed.hostname)) {
    throw new Error(`Blocked restricted metadata/internal host: ${parsed.hostname}`);
  }
  // Strip embedded credentials BEFORE any outbound network request is issued
  parsed.username = '';
  parsed.password = '';
  return parsed;
}

export interface BrowserPageSession {
  readonly pageId: string;
  readonly sessionId?: string | undefined;
  readonly url: string;
  readonly title: string;
  readonly textExcerpt: string;
  readonly updatedAt: number;
}

function stripTagBlocksLinear(html: string, tag: 'script' | 'style'): string {
  const lower = html.toLowerCase();
  const openNeedle = `<${tag}`;
  const closeNeedle = `</${tag}>`;
  let out = '';
  let pos = 0;
  while (pos < html.length) {
    const start = lower.indexOf(openNeedle, pos);
    if (start === -1) {
      out += html.slice(pos);
      break;
    }
    out += html.slice(pos, start);
    const end = lower.indexOf(closeNeedle, start + openNeedle.length);
    if (end === -1) break;
    pos = end + closeNeedle.length;
  }
  return out;
}

function extractTitleAndText(html: string): { title: string; text: string } {
  const lower = html.toLowerCase();
  let title = 'Untitled page';
  const tOpen = lower.indexOf('<title');
  if (tOpen !== -1) {
    const tGt = lower.indexOf('>', tOpen);
    const tClose = tGt !== -1 ? lower.indexOf('</title>', tGt + 1) : -1;
    if (tGt !== -1 && tClose !== -1) {
      const rawTitle = html.slice(tGt + 1, tClose).replace(/\s+/g, ' ').trim();
      if (rawTitle) title = redactLocalText(rawTitle).slice(0, 200);
    }
  }
  const noScripts = stripTagBlocksLinear(stripTagBlocksLinear(html, 'script'), 'style');
  const stripped = noScripts.replace(/<[^>]{0,2000}>/g, ' ').replace(/\s+/g, ' ').trim();
  return { title, text: redactLocalText(stripped.slice(0, 32 * 1024)) };
}

async function readBoundedResponseText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return '';
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const take = Math.min(value.byteLength, maxBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    combined.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(combined);
}

const MAX_REDIRECTS = 5;
const MAX_BODY_BYTES = 512 * 1024;
const MAX_OPEN_PAGES = 50;

export class BrowserController {
  private readonly pages = new Map<string, BrowserPageSession>();

  constructor(
    private readonly exposure?: ExposureTracker,
    private readonly fetchImpl: BrowserFetchLike = fetch,
  ) {}

  private async resolveSafeUrl(rawUrl: string): Promise<URL> {
    const parsed = assertSafeBrowserUrl(rawUrl);
    if (this.fetchImpl === fetch) {
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      if (!IP_LITERAL_RE.test(host)) {
        const records = await dnsLookup(host, { all: true });
        for (const rec of records) {
          if (isRestrictedHost(rec.address)) {
            throw new Error(`Blocked host "${host}" resolving to restricted IP ${rec.address}`);
          }
        }
      }
    }
    return parsed;
  }

  async open(url: string, sessionId?: string): Promise<BrowserPageSession> {
    let currentUrl = await this.resolveSafeUrl(url);
    const visited = new Set<string>();
    let resp: Response | undefined;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const key = currentUrl.toString();
      if (visited.has(key)) {
        throw new Error('Blocked redirect loop');
      }
      visited.add(key);
      if (sessionId) {
        this.exposure?.record(sessionId, 'browser', currentUrl.origin);
      }
      resp = await this.fetchImpl(key, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
        headers: { 'user-agent': 'GoodVibes-Browser/4.0.0-alpha.1' },
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        if (!loc) break;
        await resp.body?.cancel().catch(() => {});
        if (hop === MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        }
        currentUrl = await this.resolveSafeUrl(new URL(loc, currentUrl).toString());
        continue;
      }
      break;
    }

    if (!resp) throw new Error('Browser request failed');
    const html = await readBoundedResponseText(resp, MAX_BODY_BYTES);
    const { title, text } = extractTitleAndText(html);

    // Strip embedded credentials before storing/returning URL
    const sanitizedUrl = new URL(currentUrl.toString());
    sanitizedUrl.username = '';
    sanitizedUrl.password = '';

    const page: BrowserPageSession = {
      pageId: `page_${randomUUID().slice(0, 10)}`,
      ...(sessionId !== undefined ? { sessionId } : {}),
      url: redactLocalText(sanitizedUrl.toString()),
      title,
      textExcerpt: text,
      updatedAt: Date.now(),
    };
    if (this.pages.size >= MAX_OPEN_PAGES) {
      const oldest = this.pages.keys().next().value;
      if (oldest) this.pages.delete(oldest);
    }
    this.pages.set(page.pageId, page);
    return page;
  }

  snapshot(pageId: string): BrowserPageSession {
    const page = this.pages.get(pageId);
    if (!page) throw new Error(`Unknown browser page: ${pageId}`);
    return page;
  }

  list(): BrowserPageSession[] {
    return [...this.pages.values()];
  }

  close(pageId: string): boolean {
    return this.pages.delete(pageId);
  }

  clear(): void {
    this.pages.clear();
  }
}

export function createBrowserModule(controller = new BrowserController()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-browser',
      name: 'Browser Automation',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Web page navigation, snapshots, SSRF network guard, and session taint exposure tracking',
      capabilities: ['browser.open', 'browser.snapshot', 'browser.list', 'browser.close'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'browser.open',
        riskClass: 'network',
        description: 'Open a web URL safely and record session external exposure',
        inputSchema: z.object({ url: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => controller.open(p.url, p.sessionId),
      });
      ctx.registerRpc({
        method: 'browser.snapshot',
        riskClass: 'read',
        description: 'Read current text snapshot of an open browser page',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => controller.snapshot(p.pageId),
      });
      ctx.registerRpc({
        method: 'browser.list',
        riskClass: 'read',
        description: 'List open browser pages',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ pages: controller.list() }),
      });
      ctx.registerRpc({
        method: 'browser.close',
        riskClass: 'write',
        description: 'Close a browser page session',
        inputSchema: z.object({ pageId: z.string().min(1) }),
        handler: async (p) => ({ closed: controller.close(p.pageId) }),
      });
      ctx.registerTool?.({
        name: 'browser_open',
        description: 'Open a public web URL via GoodVibes Browser (SSRF-protected, extracts readable text, taints session exposure).',
        riskClass: 'network',
        inputSchema: z.object({ url: z.string().url() }),
        activityLabel: (input) => {
          const rawUrl = (input as { url?: string }).url;
          if (!rawUrl) return 'Opening URL';
          try {
            const parsed = new URL(rawUrl);
            parsed.username = '';
            parsed.password = '';
            return `Opening ${redactLocalText(parsed.toString())}`;
          } catch {
            return 'Opening URL';
          }
        },
        execute: async (input, toolCtx) => {
          const p = input as { url: string };
          const page = await controller.open(p.url, toolCtx.sessionId);
          return { output: `# ${page.title}\nURL: ${page.url}\n\n${page.textExcerpt}`, detail: page.title || page.url };
        },
      });
    },
    dispose() {
      controller.clear();
    },
  });
}
