import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker } from '@goodvibes/policy-jev';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafePublicHttpUrlResolved, isRestrictedHost, readBoundedTextStream } from '@goodvibes/sandbox';

export type BrowserFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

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
      await assertSafePublicHttpUrlResolved(parsed.toString());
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
    const { text: html } = await readBoundedTextStream(resp, MAX_BODY_BYTES);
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
