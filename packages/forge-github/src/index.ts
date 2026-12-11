import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { runContained } from '@goodvibes/sandbox';

export interface GitHubPullRequest {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly headBranch: string;
  readonly baseBranch: string;
}

export interface GitHubCheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly detailsUrl?: string | undefined;
}

export type GitHubFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GitHubForgeOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly fetchImpl?: GitHubFetchLike | undefined;
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
}

function safeSlug(value: string, label: string): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(value) || value === '.' || value === '..') {
    throw new Error(`Invalid GitHub ${label}: "${value}"`);
  }
  return encodeURIComponent(value);
}

function safeGitRef(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid git ${label}: "${value}"`);
  }
  return trimmed;
}

export class GitHubForgeService {
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: GitHubFetchLike;
  private readonly tokenOverride?: string | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;

  constructor(options: GitHubForgeOptions = {}) {
    this.apiBaseUrl = (options.apiBaseUrl ?? 'https://api.github.com').replace(/\/$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.tokenOverride = options.token;
    this.secretResolver = options.secretResolver;
  }

  private getToken(): string | undefined {
    return this.tokenOverride
      ?? this.secretResolver?.('GITHUB_TOKEN')
      ?? this.secretResolver?.('GH_TOKEN')
      ?? process.env['GITHUB_TOKEN']
      ?? process.env['GH_TOKEN'];
  }

  private headers(): Record<string, string> {
    const token = this.getToken();
    const h: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'GoodVibes/4.0.0-alpha.1',
    };
    if (token) h['authorization'] = `Bearer ${token}`;
    return h;
  }

  async commit(cwd: string, message: string, stageAll = true): Promise<{ sha: string }> {
    if (stageAll) {
      const add = await runContained(['git', 'add', '-A'], { cwd, workspaceRoot: cwd });
      if (add.exitCode !== 0) throw new Error(`git add failed: ${add.stderr}`);
    }
    const c = await runContained(['git', 'commit', '-m', message], { cwd, workspaceRoot: cwd });
    if (c.exitCode !== 0) throw new Error(`git commit failed: ${c.stderr || c.stdout}`);
    const rev = await runContained(['git', 'rev-parse', 'HEAD'], { cwd, workspaceRoot: cwd });
    return { sha: rev.stdout.trim() };
  }

  async push(cwd: string, remote = 'origin', branch?: string): Promise<{ ok: true; output: string }> {
    const args = ['git', 'push', '--', safeGitRef(remote, 'remote')];
    if (branch) args.push(safeGitRef(branch, 'branch'));
    const res = await runContained(args, { cwd, workspaceRoot: cwd, timeoutMs: 60_000 });
    if (res.exitCode !== 0) throw new Error(`git push failed: ${res.stderr || res.stdout}`);
    return { ok: true, output: res.stdout || res.stderr };
  }

  async createPullRequest(input: {
    readonly owner: string;
    readonly repo: string;
    readonly title: string;
    readonly head: string;
    readonly base: string;
    readonly body?: string | undefined;
    readonly draft?: boolean | undefined;
  }): Promise<GitHubPullRequest> {
    const owner = safeSlug(input.owner, 'owner');
    const repo = safeSlug(input.repo, 'repo');
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body ?? '',
        draft: input.draft ?? false,
      }),
    });
    if (!resp.ok) throw new Error(`GitHub PR create failed: HTTP ${resp.status}`);
    const pr = (await resp.json()) as {
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    };
    return {
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
      headBranch: pr.head?.ref ?? input.head,
      baseBranch: pr.base?.ref ?? input.base,
    };
  }

  async listPullRequests(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<GitHubPullRequest[]> {
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/pulls?state=${state}`, {
      headers: this.headers(),
    });
    if (!resp.ok) throw new Error(`GitHub PR list failed: HTTP ${resp.status}`);
    const list = (await resp.json()) as Array<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    }>;
    return list.map((pr) => ({
      number: pr.number,
      title: pr.title,
      state: pr.state,
      url: pr.html_url,
      headBranch: pr.head?.ref ?? '',
      baseBranch: pr.base?.ref ?? '',
    }));
  }

  async getChecks(owner: string, repo: string, ref: string): Promise<GitHubCheckRun[]> {
    const trimmedRef = ref.trim();
    if (!trimmedRef || trimmedRef === '.' || trimmedRef === '..' || trimmedRef.split('/').some((seg) => seg === '.' || seg === '..')) {
      throw new Error(`Invalid git ref: "${ref}"`);
    }
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/commits/${encodeURIComponent(trimmedRef)}/check-runs`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`GitHub check-runs failed: HTTP ${resp.status}`);
    const body = (await resp.json()) as {
      check_runs?: Array<{ name: string; status: string; conclusion: string | null; details_url?: string }>;
    };
    return (body.check_runs ?? []).map((c) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      detailsUrl: c.details_url,
    }));
  }

  async listIssues(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<Array<{ readonly number: number; readonly title: string; readonly state: string; readonly url: string }>> {
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/issues?state=${state}&per_page=30`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!resp.ok) throw new Error(`GitHub issues list failed: HTTP ${resp.status}`);
    const list = (await resp.json()) as Array<{ number: number; title: string; state: string; html_url: string; pull_request?: unknown }>;
    return list.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url }));
  }

  async createIssue(input: { readonly owner: string; readonly repo: string; readonly title: string; readonly body?: string | undefined; readonly labels?: readonly string[] | undefined }): Promise<{ readonly number: number; readonly title: string; readonly url: string }> {
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues`, {
      method: 'POST',
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({
        title: input.title,
        body: input.body ?? '',
        ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
      }),
    });
    if (!resp.ok) throw new Error(`GitHub issue creation failed: HTTP ${resp.status}`);
    const data = (await resp.json()) as { number: number; title: string; html_url: string };
    return { number: data.number, title: data.title, url: data.html_url };
  }

  async commentOnPullRequest(input: { readonly owner: string; readonly repo: string; readonly number: number; readonly body: string }): Promise<{ readonly id: number; readonly url: string }> {
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues/${Math.floor(input.number)}/comments`, {
      method: 'POST',
      headers: this.headers(),
      signal: AbortSignal.timeout(15_000),
      body: JSON.stringify({ body: input.body }),
    });
    if (!resp.ok) throw new Error(`GitHub PR comment failed: HTTP ${resp.status}`);
    const data = (await resp.json()) as { id: number; html_url: string };
    return { id: data.id, url: data.html_url };
  }
}

export function createForgeGitHubModule(service = new GitHubForgeService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-github',
      name: 'GitHub Forge',
      version: '4.0.0-alpha.1',
      kind: 'forge',
      description: 'Commit, push, open pull requests, comment, manage issues, and inspect CI checks on GitHub',
      capabilities: ['github.commit', 'github.push', 'github.pr', 'github.issues', 'github.checks'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'github.commit',
        riskClass: 'write',
        description: 'Stage and commit working tree changes',
        inputSchema: z.object({ cwd: z.string().min(1), message: z.string().min(1), stageAll: z.boolean().optional() }),
        handler: async (p) => service.commit(p.cwd, p.message, p.stageAll ?? true),
      });
      ctx.registerRpc({
        method: 'github.push',
        riskClass: 'network',
        description: 'Push a local Git branch to a remote',
        inputSchema: z.object({ cwd: z.string().min(1), remote: z.string().min(1).optional(), branch: z.string().min(1).optional() }),
        handler: async (p) => {
          await service.push(p.cwd, p.remote ?? 'origin', p.branch);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'github.pr.list',
        riskClass: 'network',
        description: 'List GitHub pull requests',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), state: z.enum(['open', 'closed', 'all']).optional() }),
        handler: async (p) => ({ pullRequests: await service.listPullRequests(p.owner, p.repo, p.state ?? 'open') }),
      });
      ctx.registerRpc({
        method: 'github.pr.create',
        riskClass: 'network',
        description: 'Create a GitHub pull request',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          title: z.string().min(1),
          head: z.string().min(1),
          base: z.string().min(1),
          body: z.string().optional(),
          draft: z.boolean().optional(),
        }),
        handler: async (p) => service.createPullRequest(p),
      });
      ctx.registerRpc({
        method: 'github.pr.comment',
        riskClass: 'network',
        description: 'Post a comment on a GitHub pull request or issue',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string().min(1),
        }),
        handler: async (p) => service.commentOnPullRequest(p),
      });
      ctx.registerRpc({
        method: 'github.issues.list',
        riskClass: 'network',
        description: 'List GitHub issues',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), state: z.enum(['open', 'closed', 'all']).optional() }),
        handler: async (p) => ({ issues: await service.listIssues(p.owner, p.repo, p.state ?? 'open') }),
      });
      ctx.registerRpc({
        method: 'github.issues.create',
        riskClass: 'network',
        description: 'Create a GitHub issue',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          title: z.string().min(1),
          body: z.string().optional(),
          labels: z.array(z.string()).optional(),
        }),
        handler: async (p) => service.createIssue(p),
      });
      ctx.registerRpc({
        method: 'github.checks',
        riskClass: 'network',
        description: 'Fetch GitHub CI check runs for a ref',
        inputSchema: z.object({ owner: z.string().min(1), repo: z.string().min(1), ref: z.string().min(1) }),
        handler: async (p) => ({ checks: await service.getChecks(p.owner, p.repo, p.ref) }),
      });
    },
  });
}
