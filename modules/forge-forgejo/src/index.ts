import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

export interface ForgejoPullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly headRef: string;
  readonly baseRef: string;
}

export interface ForgejoCommitCheck {
  readonly context: string;
  readonly status: string;
  readonly description: string;
  readonly targetUrl?: string | undefined;
}

export interface ForgejoIssue {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

export type ForgejoFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const MAX_FJ_RESPONSE_BYTES = 2 * 1024 * 1024;

function assertSlug(raw: string, label: string): string {
  const s = raw.trim();
  if (!SLUG_RE.test(s) || s === '.' || s === '..') {
    throw new Error(`Invalid Forgejo ${label}: "${redactLocalText(raw)}"`);
  }
  return encodeURIComponent(s);
}

function assertRef(raw: string): string {
  const s = raw.trim();
  if (
    !REF_RE.test(s)
    || s === '.'
    || s.includes('..')
    || s.startsWith('-')
    || s.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new Error(`Invalid git ref: "${redactLocalText(raw)}"`);
  }
  return encodeURIComponent(s);
}

function validateForgejoBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Forgejo API base must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in Forgejo API base URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Query parameters and fragments are not allowed in Forgejo API base URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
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
    throw new Error(`Blocked cloud metadata host in Forgejo API base: ${host}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

async function readBoundedJson(resp: Response, maxBytes: number): Promise<unknown> {
  if (!resp.body) return {};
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
        throw new Error(`Forgejo response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return {};
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  const text = new TextDecoder().decode(combined).trim();
  return text ? (JSON.parse(text) ?? {}) : {};
}

export class ForgejoService {
  constructor(
    private readonly fetchImpl: ForgejoFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const rawBase = this.env['FORGEJO_API_BASE']?.trim();
    const token = this.env['FORGEJO_TOKEN']?.trim();
    if (!rawBase) throw new Error('FORGEJO_API_BASE is not configured');
    if (!token) throw new Error('FORGEJO_TOKEN is not configured');
    const baseUrl = validateForgejoBaseUrl(rawBase);
    try {
      const resp = await this.fetchImpl(`${baseUrl}${path}`, {
        method: init?.method ?? 'GET',
        redirect: 'error',
        headers: {
          authorization: `token ${token}`,
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      if (!resp.ok) throw new Error(`Forgejo API failed: HTTP ${resp.status}`);
      const json = await readBoundedJson(resp, MAX_FJ_RESPONSE_BYTES);
      return redactValue(json, 'local', { secretValues: [token] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  async listPullRequests(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<ForgejoPullRequest[]> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repo');
    const rows = await this.request<Array<Record<string, unknown>>>(`/api/v1/repos/${o}/${r}/pulls?state=${state}`);
    return (Array.isArray(rows) ? rows : []).map((row) => {
      const head = (row['head'] ?? {}) as Record<string, unknown>;
      const base = (row['base'] ?? {}) as Record<string, unknown>;
      return {
        number: Number(row['number'] ?? 0),
        title: String(row['title'] ?? ''),
        state: String(row['state'] ?? ''),
        url: String(row['html_url'] ?? ''),
        headRef: String(head['ref'] ?? ''),
        baseRef: String(base['ref'] ?? ''),
      };
    });
  }

  async createPullRequest(input: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body?: string | undefined;
  }): Promise<ForgejoPullRequest> {
    const o = assertSlug(input.owner, 'owner');
    const r = assertSlug(input.repo, 'repo');
    const row = await this.request<Record<string, unknown>>(`/api/v1/repos/${o}/${r}/pulls`, {
      method: 'POST',
      body: { title: input.title, head: input.head, base: input.base, ...(input.body !== undefined ? { body: input.body } : {}) },
    });
    const head = (row['head'] ?? {}) as Record<string, unknown>;
    const base = (row['base'] ?? {}) as Record<string, unknown>;
    return {
      number: Number(row['number'] ?? 0),
      title: String(row['title'] ?? input.title),
      state: String(row['state'] ?? 'open'),
      url: String(row['html_url'] ?? ''),
      headRef: String(head['ref'] ?? input.head),
      baseRef: String(base['ref'] ?? input.base),
    };
  }

  async getCommitChecks(owner: string, repo: string, ref: string): Promise<ForgejoCommitCheck[]> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repo');
    const safeRef = assertRef(ref);
    const data = await this.request<{ statuses?: Array<Record<string, unknown>> }>(`/api/v1/repos/${o}/${r}/commits/${safeRef}/status`);
    return (Array.isArray(data.statuses) ? data.statuses : []).map((s) => ({
      context: String(s['context'] ?? ''),
      status: String(s['status'] ?? ''),
      description: String(s['description'] ?? ''),
      ...(typeof s['target_url'] === 'string' && s['target_url'] ? { targetUrl: s['target_url'] } : {}),
    }));
  }

  async listIssues(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<ForgejoIssue[]> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repo');
    const rows = await this.request<Array<Record<string, unknown>>>(`/api/v1/repos/${o}/${r}/issues?state=${state}&type=issues`);
    return (Array.isArray(rows) ? rows : []).map((row) => ({
      number: Number(row['number'] ?? 0),
      title: String(row['title'] ?? ''),
      state: String(row['state'] ?? ''),
      url: String(row['html_url'] ?? ''),
    }));
  }
}

export function createForgejoModule(service = new ForgejoService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-forgejo',
      name: 'Forgejo / Gitea Forge',
      version: '4.0.0-alpha.1',
      kind: 'forge',
      description: 'Forgejo and Gitea pull requests, commit status checks, and issues via REST API v1',
      capabilities: ['forgejo.prs.list', 'forgejo.prs.create', 'forgejo.checks.get', 'forgejo.issues.list'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'forgejo.prs.list',
        riskClass: 'read',
        description: 'List Forgejo pull requests',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), state: z.enum(['open', 'closed', 'all']).optional() }),
        handler: async (p) => ({ pullRequests: await service.listPullRequests(p.owner, p.repo, p.state ?? 'open') }),
      });
      ctx.registerRpc({
        method: 'forgejo.prs.create',
        riskClass: 'network',
        description: 'Create a Forgejo pull request',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          title: z.string().trim().min(1),
          head: z.string().trim().min(1),
          base: z.string().trim().min(1),
          body: z.string().optional(),
        }),
        handler: async (p) => service.createPullRequest(p),
      });
      ctx.registerRpc({
        method: 'forgejo.checks.get',
        riskClass: 'read',
        description: 'Fetch Forgejo commit status checks',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), ref: z.string().min(1) }),
        handler: async (p) => ({ checks: await service.getCommitChecks(p.owner, p.repo, p.ref) }),
      });
      ctx.registerRpc({
        method: 'forgejo.issues.list',
        riskClass: 'read',
        description: 'List Forgejo repository issues',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), state: z.enum(['open', 'closed', 'all']).optional() }),
        handler: async (p) => ({ issues: await service.listIssues(p.owner, p.repo, p.state ?? 'open') }),
      });
    },
  });
}
