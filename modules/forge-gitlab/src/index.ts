import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrl, readBoundedJsonStrict } from '@goodvibes/sandbox';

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
  return assertSafeServiceBaseUrl(raw, 'GitLab API base');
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
      const json = await readBoundedJsonStrict(resp, MAX_GL_RESPONSE_BYTES, 'GitLab response');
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
      ctx.registerTool?.({
        name: 'gitlab_mrs',
        description: 'List GitLab merge requests for a project path (group/repo).',
        riskClass: 'read',
        inputSchema: z.object({ projectPath: z.string().min(3), state: z.enum(['opened', 'closed', 'merged', 'all']).optional() }),
        activityLabel: (i) => `Listing GitLab MRs (${(i as { projectPath?: string }).projectPath ?? ''})`,
        execute: async (i) => {
          const p = i as { projectPath: string; state?: 'opened' | 'closed' | 'merged' | 'all' };
          const mrs = await service.listMergeRequests(p.projectPath, p.state ?? 'opened');
          return { output: mrs.map((m) => `- !${m.iid} [${m.state}] ${m.title}`).join('\n') || '(no MRs)', detail: `${mrs.length} MRs` };
        },
      });
    },
  });
}
