import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

export interface GitLabMergeRequest {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
}

export interface GitLabPipelineCheck {
  readonly id: number;
  readonly status: string;
  readonly ref: string;
  readonly webUrl: string;
}

export interface GitLabIssue {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

export type GitLabFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROJECT_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const MAX_GL_RESPONSE_BYTES = 2 * 1024 * 1024;

function validateProjectPath(raw: string): string {
  const path = raw.trim().replace(/^\/+|\/+$/g, '');
  if (!PROJECT_PATH_RE.test(path) || path.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`Invalid GitLab projectPath: "${redactLocalText(raw)}"`);
  }
  return encodeURIComponent(path);
}

function validateGitLabBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`GitLab API base must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in GitLab API base URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Query parameters and fragments are not allowed in GitLab API base URL');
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
    throw new Error(`Blocked cloud metadata host in GitLab API base: ${host}`);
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
        throw new Error(`GitLab response exceeded ${maxBytes} byte limit`);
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

export class GitLabForgeService {
  constructor(
    private readonly fetchImpl: GitLabFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const token = this.env['GITLAB_TOKEN']?.trim();
    if (!token) throw new Error('GITLAB_TOKEN is not configured');
    const baseUrl = validateGitLabBaseUrl(this.env['GITLAB_API_BASE']?.trim() || 'https://gitlab.com/api/v4');
    try {
      const resp = await this.fetchImpl(`${baseUrl}${path}`, {
        method: init?.method ?? 'GET',
        redirect: 'error',
        headers: {
          'private-token': token,
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      if (!resp.ok) throw new Error(`GitLab API failed: HTTP ${resp.status}`);
      const json = await readBoundedJson(resp, MAX_GL_RESPONSE_BYTES);
      return redactValue(json, 'local', { secretValues: [token] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  async listMergeRequests(projectPath: string, state: 'opened' | 'closed' | 'merged' | 'all' = 'opened'): Promise<GitLabMergeRequest[]> {
    const encoded = validateProjectPath(projectPath);
    const rows = await this.request<Array<Record<string, unknown>>>(`/projects/${encoded}/merge_requests?state=${state}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      iid: Number(r['iid'] ?? 0),
      title: String(r['title'] ?? ''),
      state: String(r['state'] ?? ''),
      webUrl: String(r['web_url'] ?? ''),
      sourceBranch: String(r['source_branch'] ?? ''),
      targetBranch: String(r['target_branch'] ?? ''),
    }));
  }

  async createMergeRequest(input: {
    readonly projectPath: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly title: string;
    readonly description?: string | undefined;
  }): Promise<GitLabMergeRequest> {
    const encoded = validateProjectPath(input.projectPath);
    const r = await this.request<Record<string, unknown>>(`/projects/${encoded}/merge_requests`, {
      method: 'POST',
      body: {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    return {
      iid: Number(r['iid'] ?? 0),
      title: String(r['title'] ?? input.title),
      state: String(r['state'] ?? 'opened'),
      webUrl: String(r['web_url'] ?? ''),
      sourceBranch: String(r['source_branch'] ?? input.sourceBranch),
      targetBranch: String(r['target_branch'] ?? input.targetBranch),
    };
  }

  async listPipelineChecks(projectPath: string, ref?: string): Promise<GitLabPipelineCheck[]> {
    const encoded = validateProjectPath(projectPath);
    const qs = ref ? `?ref=${encodeURIComponent(ref)}` : '';
    const rows = await this.request<Array<Record<string, unknown>>>(`/projects/${encoded}/pipelines${qs}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      id: Number(r['id'] ?? 0),
      status: String(r['status'] ?? ''),
      ref: String(r['ref'] ?? ''),
      webUrl: String(r['web_url'] ?? ''),
    }));
  }

  async listIssues(projectPath: string, state: 'opened' | 'closed' | 'all' = 'opened'): Promise<GitLabIssue[]> {
    const encoded = validateProjectPath(projectPath);
    const rows = await this.request<Array<Record<string, unknown>>>(`/projects/${encoded}/issues?state=${state}`);
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      iid: Number(r['iid'] ?? 0),
      title: String(r['title'] ?? ''),
      state: String(r['state'] ?? ''),
      webUrl: String(r['web_url'] ?? ''),
    }));
  }
}

export function createGitLabForgeModule(service = new GitLabForgeService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-gitlab',
      name: 'GitLab Forge',
      version: '4.0.0-alpha.1',
      kind: 'forge',
      description: 'GitLab merge requests, pipeline status checks, and issues via GitLab REST API v4',
      capabilities: ['gitlab.mrs.list', 'gitlab.mrs.create', 'gitlab.pipelines.list', 'gitlab.issues.list'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'gitlab.mrs.list',
        riskClass: 'read',
        description: 'List GitLab merge requests',
        inputSchema: z.object({ projectPath: z.string().min(3), state: z.enum(['opened', 'closed', 'merged', 'all']).optional() }),
        handler: async (p) => ({ mergeRequests: await service.listMergeRequests(p.projectPath, p.state ?? 'opened') }),
      });
      ctx.registerRpc({
        method: 'gitlab.mrs.create',
        riskClass: 'network',
        description: 'Create a GitLab merge request',
        inputSchema: z.object({
          projectPath: z.string().min(3),
          sourceBranch: z.string().trim().min(1),
          targetBranch: z.string().trim().min(1),
          title: z.string().trim().min(1),
          description: z.string().optional(),
        }),
        handler: async (p) => service.createMergeRequest(p),
      });
      ctx.registerRpc({
        method: 'gitlab.pipelines.list',
        riskClass: 'read',
        description: 'List GitLab pipeline checks for a project/ref',
        inputSchema: z.object({ projectPath: z.string().min(3), ref: z.string().optional() }),
        handler: async (p) => ({ pipelines: await service.listPipelineChecks(p.projectPath, p.ref) }),
      });
      ctx.registerRpc({
        method: 'gitlab.issues.list',
        riskClass: 'read',
        description: 'List GitLab project issues',
        inputSchema: z.object({ projectPath: z.string().min(3), state: z.enum(['opened', 'closed', 'all']).optional() }),
        handler: async (p) => ({ issues: await service.listIssues(p.projectPath, p.state ?? 'opened') }),
      });
    },
  });
}
