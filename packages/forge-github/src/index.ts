import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  assertSafeWorkspaceDir,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  runContained,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

const MAX_GITHUB_RESPONSE_BYTES = 2 * 1024 * 1024;
const GITHUB_REQUEST_TIMEOUT_MS = 15_000;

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

export interface GitHubWebhookEvent {
  readonly event: string;
  readonly deliveryId: string;
  readonly action?: string | undefined;
  readonly repository?: { readonly owner: string; readonly name: string; readonly fullName: string } | undefined;
  readonly sender?: string | undefined;
  readonly number?: number | undefined;
  readonly body?: string | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}

export type GitHubFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface GitHubForgeOptions {
  readonly apiBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly fetchImpl?: GitHubFetchLike | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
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

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
  return value;
}

/**
 * Constant-time HMAC-SHA256 verification of GitHub's `X-Hub-Signature-256` webhook header.
 */
export function verifyGitHubWebhookSignature(
  rawBody: string | Uint8Array,
  signatureHeader: string | null | undefined,
  secret: string,
): boolean {
  if (!secret || !signatureHeader) return false;
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith('sha256=')) return false;
  const providedHex = trimmed.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', secret).update(rawBody).digest('hex');
  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

function readHeaderCaseInsensitive(headers: Readonly<Record<string, string | undefined>> | Headers, name: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(name) ?? undefined;
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * Parse and optionally HMAC-verify an inbound GitHub webhook payload.
 */
export function parseGitHubWebhookEvent(
  headers: Readonly<Record<string, string | undefined>> | Headers,
  rawBody: string,
  options?: { readonly secret?: string | undefined },
): GitHubWebhookEvent {
  if (options?.secret !== undefined) {
    const sig = readHeaderCaseInsensitive(headers, 'x-hub-signature-256');
    if (!verifyGitHubWebhookSignature(rawBody, sig, options.secret)) {
      throw new Error('Invalid GitHub webhook HMAC-SHA256 signature');
    }
  }
  const event = readHeaderCaseInsensitive(headers, 'x-github-event')?.trim() ?? '';
  const deliveryId = readHeaderCaseInsensitive(headers, 'x-github-delivery')?.trim() ?? '';
  if (!event) throw new Error('Missing X-GitHub-Event header');
  if (!deliveryId) throw new Error('Missing X-GitHub-Delivery header');
  const parsed = JSON.parse(rawBody) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('GitHub webhook payload must be a JSON object');
  }
  const obj = parsed as Record<string, unknown>;
  const repoObj = obj['repository'] && typeof obj['repository'] === 'object' ? (obj['repository'] as Record<string, unknown>) : undefined;
  const ownerObj = repoObj?.['owner'] && typeof repoObj['owner'] === 'object' ? (repoObj['owner'] as Record<string, unknown>) : undefined;
  const ownerLogin = typeof ownerObj?.['login'] === 'string' ? ownerObj['login'] : undefined;
  const repoName = typeof repoObj?.['name'] === 'string' ? repoObj['name'] : undefined;
  const fullName = typeof repoObj?.['full_name'] === 'string'
    ? repoObj['full_name']
    : ownerLogin && repoName
      ? `${ownerLogin}/${repoName}`
      : undefined;
  const senderObj = obj['sender'] && typeof obj['sender'] === 'object' ? (obj['sender'] as Record<string, unknown>) : undefined;
  const prObj = obj['pull_request'] && typeof obj['pull_request'] === 'object' ? (obj['pull_request'] as Record<string, unknown>) : undefined;
  const issueObj = obj['issue'] && typeof obj['issue'] === 'object' ? (obj['issue'] as Record<string, unknown>) : undefined;
  const commentObj = obj['comment'] && typeof obj['comment'] === 'object' ? (obj['comment'] as Record<string, unknown>) : undefined;
  const reviewObj = obj['review'] && typeof obj['review'] === 'object' ? (obj['review'] as Record<string, unknown>) : undefined;

  const num = typeof prObj?.['number'] === 'number'
    ? prObj['number']
    : typeof issueObj?.['number'] === 'number'
      ? issueObj['number']
      : typeof obj['number'] === 'number'
        ? obj['number']
        : undefined;
  const body = typeof commentObj?.['body'] === 'string'
    ? commentObj['body']
    : typeof reviewObj?.['body'] === 'string'
      ? reviewObj['body']
      : typeof prObj?.['body'] === 'string'
        ? prObj['body']
        : typeof issueObj?.['body'] === 'string'
          ? issueObj['body']
          : undefined;

  return {
    event,
    deliveryId,
    ...(typeof obj['action'] === 'string' ? { action: obj['action'] } : {}),
    ...(ownerLogin && repoName && fullName ? { repository: { owner: ownerLogin, name: repoName, fullName } } : {}),
    ...(typeof senderObj?.['login'] === 'string' ? { sender: senderObj['login'] } : {}),
    ...(num !== undefined ? { number: num } : {}),
    ...(body !== undefined ? { body } : {}),
    payload: obj,
  };
}

/** Bounded delivery-ID deduplicator for inbound GitHub webhooks. */
export class GitHubWebhookDeduplicator {
  private readonly seen = new Map<string, number>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(options?: { readonly maxEntries?: number | undefined; readonly ttlMs?: number | undefined }) {
    this.maxEntries = Math.max(16, options?.maxEntries ?? 1024);
    this.ttlMs = Math.max(1_000, options?.ttlMs ?? 10 * 60_000);
  }

  /** Returns `true` if `deliveryId` is new (and records it), `false` if already seen within TTL. */
  record(deliveryId: string, now = Date.now()): boolean {
    const key = deliveryId.trim();
    if (!key) return false;
    const prev = this.seen.get(key);
    if (prev !== undefined && now - prev <= this.ttlMs) {
      return false;
    }
    this.seen.delete(key);
    this.seen.set(key, now);
    if (this.seen.size > this.maxEntries) {
      for (const [k, ts] of this.seen) {
        if (now - ts > this.ttlMs || this.seen.size > this.maxEntries) {
          this.seen.delete(k);
        }
        if (this.seen.size <= this.maxEntries) break;
      }
    }
    return true;
  }
}

export class GitHubForgeService {
  private readonly apiBaseUrl: string;
  private readonly isCustomApiBaseUrl: boolean;
  private readonly fetchImpl: GitHubFetchLike;
  private readonly dnsLookupFn?: DnsLookupFn | undefined;
  private readonly tokenOverride?: string | undefined;
  private readonly secretResolver?: ((key: string) => string | undefined) | undefined;

  constructor(options: GitHubForgeOptions = {}) {
    const rawBase = options.apiBaseUrl ?? 'https://api.github.com';
    this.isCustomApiBaseUrl = options.apiBaseUrl !== undefined;
    this.apiBaseUrl = assertSafeServiceBaseUrl(rawBase, 'GitHub API base URL');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.dnsLookupFn = options.dnsLookupFn;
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

  private secretValues(): string[] {
    const token = this.getToken();
    return token ? [token] : [];
  }

  private headers(): Record<string, string> {
    const token = this.getToken();
    const h: Record<string, string> = {
      accept: 'application/vnd.github+json',
      'content-type': 'application/json',
      'user-agent': 'GoodVibes/4.0.0-alpha.1',
      'x-github-api-version': '2022-11-28',
    };
    if (token) h['authorization'] = `Bearer ${token}`;
    return h;
  }

  private async requestJson<T>(
    path: string,
    init: { readonly method?: string | undefined; readonly body?: string | undefined },
    label: string,
  ): Promise<T> {
    const targetUrl = `${this.apiBaseUrl}${path}`;
    const useRealTransport = this.fetchImpl === fetch;
    let resp: Response;
    if (useRealTransport) {
      const dest = this.isCustomApiBaseUrl
        ? await resolveSafeServiceDestination(this.apiBaseUrl, 'GitHub API base URL', {
            dnsLookupFn: this.dnsLookupFn,
          })
        : await resolveSafePublicDestination(this.apiBaseUrl, this.dnsLookupFn, { requireHttps: true });
      resp = await pinnedHttpRequestAnyAddress(new URL(targetUrl), dest.addresses, {
        method: init.method ?? 'GET',
        headers: this.headers(),
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    } else {
      if (this.dnsLookupFn !== undefined) {
        if (this.isCustomApiBaseUrl) {
          await resolveSafeServiceDestination(this.apiBaseUrl, 'GitHub API base URL', {
            dnsLookupFn: this.dnsLookupFn,
          });
        } else {
          await resolveSafePublicDestination(this.apiBaseUrl, this.dnsLookupFn, { requireHttps: true });
        }
      } else {
        assertSafeServiceBaseUrl(this.apiBaseUrl, 'GitHub API base URL');
      }
      resp = await this.fetchImpl(targetUrl, {
        method: init.method ?? 'GET',
        headers: this.headers(),
        redirect: 'error',
        signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
        ...(init.body !== undefined ? { body: init.body } : {}),
      });
    }
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${label} refused HTTP redirect (${resp.status})`);
    }
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${label} failed: HTTP ${resp.status}`);
    }
    return (await readBoundedJsonStrict(resp, MAX_GITHUB_RESPONSE_BYTES, label)) as T;
  }

  async commit(cwd: string, message: string, stageAll = true): Promise<{ sha: string }> {
    const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
    if (stageAll) {
      const add = await runContained(['git', 'add', '-A'], { cwd: safeCwd, workspaceRoot: safeCwd });
      if (add.exitCode !== 0) throw new Error(`git add failed: ${redactLocalText(add.stderr, this.secretValues())}`);
    }
    const c = await runContained(['git', 'commit', '-m', message], { cwd: safeCwd, workspaceRoot: safeCwd });
    if (c.exitCode !== 0) throw new Error(`git commit failed: ${redactLocalText(c.stderr || c.stdout, this.secretValues())}`);
    const rev = await runContained(['git', 'rev-parse', 'HEAD'], { cwd: safeCwd, workspaceRoot: safeCwd });
    return { sha: rev.stdout.trim() };
  }

  async push(cwd: string, remote = 'origin', branch?: string): Promise<{ ok: true; output: string }> {
    const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
    const args = ['git', 'push', '--', safeGitRef(remote, 'remote')];
    if (branch) args.push(safeGitRef(branch, 'branch'));
    const res = await runContained(args, { cwd: safeCwd, workspaceRoot: safeCwd, timeoutMs: 60_000 });
    const secrets = this.secretValues();
    if (res.exitCode !== 0) {
      throw new Error(`git push failed: ${redactLocalText(res.stderr || res.stdout, secrets)}`);
    }
    return { ok: true, output: redactLocalText(res.stdout || res.stderr, secrets) };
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
    const pr = await this.requestJson<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    }>(
      `/repos/${owner}/${repo}/pulls`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          head: input.head,
          base: input.base,
          body: input.body ?? '',
          draft: input.draft ?? false,
        }),
      },
      'GitHub PR create',
    );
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
    const list = await this.requestJson<Array<{
      number: number;
      title: string;
      state: string;
      html_url: string;
      head?: { ref?: string };
      base?: { ref?: string };
    }>>(
      `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/pulls?state=${state}`,
      {},
      'GitHub PR list',
    );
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
    const body = await this.requestJson<{
      check_runs?: Array<{ name: string; status: string; conclusion: string | null; details_url?: string }>;
    }>(
      `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/commits/${encodeURIComponent(trimmedRef)}/check-runs`,
      {},
      'GitHub check-runs',
    );
    return (body.check_runs ?? []).map((c) => ({
      name: c.name,
      status: c.status,
      conclusion: c.conclusion,
      detailsUrl: c.details_url,
    }));
  }

  async listIssues(owner: string, repo: string, state: 'open' | 'closed' | 'all' = 'open'): Promise<Array<{ readonly number: number; readonly title: string; readonly state: string; readonly url: string }>> {
    const list = await this.requestJson<Array<{ number: number; title: string; state: string; html_url: string; pull_request?: unknown }>>(
      `/repos/${safeSlug(owner, 'owner')}/${safeSlug(repo, 'repo')}/issues?state=${state}&per_page=30`,
      {},
      'GitHub issues list',
    );
    return list.filter((i) => !i.pull_request).map((i) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url }));
  }

  async createIssue(input: { readonly owner: string; readonly repo: string; readonly title: string; readonly body?: string | undefined; readonly labels?: readonly string[] | undefined }): Promise<{ readonly number: number; readonly title: string; readonly url: string }> {
    const data = await this.requestJson<{ number: number; title: string; html_url: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: input.title,
          body: input.body ?? '',
          ...(input.labels && input.labels.length > 0 ? { labels: input.labels } : {}),
        }),
      },
      'GitHub issue creation',
    );
    return { number: data.number, title: data.title, url: data.html_url };
  }

  async commentOnPullRequest(input: { readonly owner: string; readonly repo: string; readonly number: number; readonly body: string }): Promise<{ readonly id: number; readonly url: string }> {
    const num = assertPositiveInt(Math.floor(input.number), 'GitHub PR/issue number');
    const data = await this.requestJson<{ id: number; html_url: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/issues/${num}/comments`,
      {
        method: 'POST',
        body: JSON.stringify({ body: input.body }),
      },
      'GitHub PR comment',
    );
    return { id: data.id, url: data.html_url };
  }

  async postPRReview(input: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly body: string;
    readonly event: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
  }): Promise<{ readonly id: number; readonly state: string; readonly url: string }> {
    const num = assertPositiveInt(Math.floor(input.number), 'GitHub PR number');
    const data = await this.requestJson<{ id: number; state?: string; html_url?: string }>(
      `/repos/${safeSlug(input.owner, 'owner')}/${safeSlug(input.repo, 'repo')}/pulls/${num}/reviews`,
      {
        method: 'POST',
        body: JSON.stringify({ body: input.body, event: input.event }),
      },
      'GitHub PR review',
    );
    return { id: data.id, state: data.state ?? input.event, url: data.html_url ?? '' };
  }

  /**
   * Check whether a comment or review carrying `marker` (e.g. `<!-- goodvibes:op=<id> -->`)
   * already exists on the target issue/PR to prevent duplicate replies across restarts.
   */
  async hasReplyWithMarker(input: {
    readonly owner: string;
    readonly repo: string;
    readonly number: number;
    readonly kind: 'issue-comment' | 'pr-review';
    readonly marker: string;
    readonly sinceMs?: number | undefined;
  }): Promise<boolean> {
    const num = assertPositiveInt(Math.floor(input.number), 'GitHub PR/issue number');
    const owner = safeSlug(input.owner, 'owner');
    const repo = safeSlug(input.repo, 'repo');
    const path = input.kind === 'pr-review'
      ? `/repos/${owner}/${repo}/pulls/${num}/reviews?per_page=100`
      : `/repos/${owner}/${repo}/issues/${num}/comments?per_page=100${input.sinceMs !== undefined ? `&since=${encodeURIComponent(new Date(input.sinceMs).toISOString())}` : ''}`;
    const items = await this.requestJson<unknown>(path, {}, 'GitHub marker check');
    return Array.isArray(items) && items.some(
      (item) => Boolean(item) && typeof item === 'object' && typeof (item as { body?: unknown }).body === 'string' && ((item as { body: string }).body).includes(input.marker),
    );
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
        method: 'github.pr.review',
        riskClass: 'network',
        description: 'Post a review on a GitHub pull request',
        inputSchema: z.object({
          owner: z.string().min(1),
          repo: z.string().min(1),
          number: z.number().int().positive(),
          body: z.string(),
          event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
        }),
        handler: async (p) => service.postPRReview(p),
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
