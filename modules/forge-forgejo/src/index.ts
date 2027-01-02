import { z } from 'zod';
import {
  BranchNotThereError,
  cantBe,
  cantBeRead,
  chatsOf,
  defineModule,
  type EnteredKeys,
  firstChars,
  type GoodVibesModule,
  hasLineBreak,
  isBranchName,
  isNotReadable,
  type ListPage,
  nameRepository,
  notEncrypted,
  readListPage,
  RefusedError,
  type RepositoryFinder,
  sayMorePages,
  serviceMoved,
  ServiceRefusedError,
  signInFor,
  SignInNeededError,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  askerAt,
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  meaningOfFailedJob,
  nextPageQuery,
  pageQuery,
  readBoundedJsonStrict,
  readNeededJson,
  requestFromService,
  resolveSafeServiceDestination,
  serviceRefusal,
  whyServiceFailed,
  type DnsLookupFn,
  type FailedJobMeans,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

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
  readonly createdAt?: string | undefined;
  /** The commit it is about. */
  readonly commit?: string | undefined;
}

export interface ForgejoIssue {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

type ForgejoListState = 'open' | 'closed' | 'all';

export type ForgejoFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const FORGEJO_STATES: ReadonlySet<string> = new Set(['open', 'closed', 'all']);
const MAX_FJ_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function assertSlug(raw: string, label: string): string {
  const s = raw.trim();
  if (!SLUG_RE.test(s) || s === '.' || s === '..') {
    throw new Error(cantBe(raw, label, 'Forgejo'));
  }
  return encodeURIComponent(s);
}

function assertRef(raw: string): string {
  const s = raw.trim();
  if (!isBranchName(s)) throw new Error(cantBe(raw, 'branch', 'Forgejo'));
  return encodeURIComponent(s);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** The same page, whether the address is given with the host or without it. */
function isSamePage(url: unknown, other: string): boolean {
  const pathOf = (raw: string): string | undefined =>
    URL.canParse(raw, 'https://any.invalid') ? new URL(raw, 'https://any.invalid').pathname.toLowerCase() : undefined;
  const path = typeof url === 'string' ? pathOf(url) : undefined;
  return path !== undefined && path === pathOf(other);
}

function validateForgejoBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('FORGEJO_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('FORGEJO_API_BASE'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Forgejo');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('FORGEJO_TOKEN', host));
    }
  }
  return safe;
}

export interface ForgejoServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly stop?: AbortSignal | undefined;
}

export class ForgejoService {
  constructor(
    private readonly fetchImpl: ForgejoFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: ForgejoServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. */
  until(stop: AbortSignal | undefined): ForgejoService {
    return stop ? new ForgejoService(this.fetchImpl, this.env, { ...this.options, stop }) : this;
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateForgejoBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'the address of Forgejo', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        signal: this.options?.stop,
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  private signIn(): ReturnType<typeof signInFor> {
    return signInFor('FORGEJO_TOKEN', {
      env: this.env,
      saved: this.options?.vaultSecretResolver,
      isSaved: this.options?.hasVaultKey,
      outsideKey: this.options?.outsideKey,
    });
  }

  asker(): string {
    const { token, address } = this.signIn();
    return askerAt(address, token);
  }

  /** `readPage` picks what is needed out of a page of a list. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown; readonly mayBeEmpty?: boolean },
    readPage?: (json: unknown, headers: Headers) => T,
  ): Promise<T> {
    const { token, address } = this.signIn();
    try {
      const dest = await this.resolveDestination(address);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('FORGEJO_TOKEN', dest.url.hostname));
        }
      }
      // The part for programs stands in the paths below, and may have been entered with the address too.
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/(?:\/api\/v1)?\/?$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `token ${token}`,
        'content-type': 'application/json',
      };
      const resp = await requestFromService('Forgejo', targetUrl, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Forgejo', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('Forgejo', resp, (said) => redactKnownValues(said, [token]));
      const read = init?.mayBeEmpty ? readBoundedJsonStrict : readNeededJson;
      const json = await read(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_FJ_RESPONSE_BYTES, 'Forgejo');
      return readPage ? readPage(json, resp.headers) : json as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method === 'POST'), [token]));
    }
  }

  async listPullRequests(owner: string, repo: string, state: ForgejoListState = 'open'): Promise<ForgejoPullRequest[]> {
    return [...(await this.pageOfPullRequests(owner, repo, state)).items];
  }

  /** One page of the pull requests, or without a cursor all of them. */
  async pageOfPullRequests(owner: string, repo: string, state: ForgejoListState = 'open', cursor?: string): Promise<ListPage<ForgejoPullRequest>> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repository');
    if (typeof state !== 'string' || !FORGEJO_STATES.has(state)) {
      throw new Error(`Invalid Forgejo pull request state: "${String(state)}"`);
    }
    return this.pageOfList(`/api/v1/repos/${o}/${r}/pulls`, { state, limit: '50' }, cursor, (row) => {
      const head = isRecord(row['head']) ? row['head'] : {};
      const base = isRecord(row['base']) ? row['base'] : {};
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

  private async pageOfList<T extends { readonly number: number }>(
    path: string,
    query: Readonly<Record<string, string>>,
    cursor: string | undefined,
    read: (row: Record<string, unknown>) => T,
  ): Promise<ListPage<T>> {
    return readListPage(cursor, (page) => this.request(`${path}?${pageQuery(query, page)}`, {}, (rows, headers) => ({
      items: (Array.isArray(rows) ? rows.filter(isRecord) : []).map(read),
      nextCursor: nextPageQuery(headers),
    })), (item) => item.number);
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
    const r = assertSlug(input.repo, 'repository');
    const raw = await this.request<unknown>(`/api/v1/repos/${o}/${r}/pulls`, {
      method: 'POST',
      body: { title: input.title, head: input.head, base: input.base, ...(input.body !== undefined ? { body: input.body } : {}) },
    });
    const row = isRecord(raw) ? raw : {};
    const head = isRecord(row['head']) ? row['head'] : {};
    const base = isRecord(row['base']) ? row['base'] : {};
    return {
      number: Number(row['number'] ?? 0),
      title: String(row['title'] ?? input.title),
      state: String(row['state'] ?? 'open'),
      url: String(row['html_url'] ?? ''),
      headRef: String(head['ref'] ?? input.head),
      baseRef: String(base['ref'] ?? input.base),
    };
  }

  /** The branch that changes go into unless another one is named. Undefined when nothing was pushed yet. */
  async mainBranch(owner: string, repo: string): Promise<string | undefined> {
    const repository = await this.request<unknown>(`/api/v1/repos/${assertSlug(owner, 'owner')}/${assertSlug(repo, 'repository')}`);
    if (!isRecord(repository) || repository['empty'] === true) return undefined;
    return typeof repository['default_branch'] === 'string' && repository['default_branch'] ? repository['default_branch'] : undefined;
  }

  /** What has checked the newest commit of a branch, or of the main one when none is named. */
  async getCommitChecks(owner: string, repo: string, branch?: string): Promise<ForgejoCommitCheck[]> {
    const ref = branch ?? await this.mainBranch(owner, repo);
    if (ref === undefined) return [];
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repository');
    const safeRef = assertRef(ref);
    const statuses: Record<string, unknown>[] = [];
    let commit: string | undefined;
    const known = new Set<unknown>();
    for (let page = 1, isLast = false; !isLast; page += 1) {
      const { data, total } = await this.request(`/api/v1/repos/${o}/${r}/commits/${safeRef}/status?limit=50&page=${page}`, { mayBeEmpty: true }, (body, headers) => ({
        // Some servers send nothing at all for a commit without checks
        data: body, total: Number(headers.get('x-total-count')),
      })).catch(async (err: unknown) => {
        if (!(err instanceof ServiceRefusedError) || err.status !== 404) throw err;
        // Says the same of a repository that the token may not see.
        await this.request<unknown>(`/api/v1/repos/${o}/${r}`);
        throw new BranchNotThereError('Forgejo', ref.trim());
      });
      if (isRecord(data) && typeof data['sha'] === 'string') commit = data['sha'];
      const batch = isRecord(data) && Array.isArray(data['statuses']) ? data['statuses'].filter(isRecord) : [];
      const added = batch.filter((s) => !known.has(s['context']));
      for (const status of added) known.add(status['context']);
      statuses.push(...added);
      // A page that is not the last one has 50, or 30, or as many as the server is set to, which then says that there are more.
      isLast = added.length === 0 || (batch.length < 30 && !(total > statuses.length));
    }
    return statuses.map((s) => ({
      context: String(s['context'] ?? ''),
      status: String(s['status'] ?? ''),
      description: String(s['description'] ?? ''),
      ...(typeof s['target_url'] === 'string' && s['target_url'] ? { targetUrl: s['target_url'] } : {}),
      ...(typeof s['created_at'] === 'string' ? { createdAt: s['created_at'] } : {}),
      ...(commit !== undefined ? { commit } : {}),
    }));
  }

  /** The commit that a branch is at, or a pull request. */
  async newestCommit(owner: string, repo: string, ref: string, prNumber?: number): Promise<string | undefined> {
    const repository = `/api/v1/repos/${assertSlug(owner, 'owner')}/${assertSlug(repo, 'repository')}`;
    const read = async (path: string): Promise<Record<string, unknown> | undefined> => {
      try {
        const found = await this.request<unknown>(`${repository}/${path}`);
        return isRecord(found) ? found : undefined;
      } catch (err) {
        if (isNotReadable(err)) return undefined;
        throw err;
      }
    };
    const head = prNumber === undefined ? undefined : (await read(`pulls/${prNumber}`))?.['head'];
    if (isRecord(head) && typeof head['sha'] === 'string') return head['sha'];
    const commit = (await read(`branches/${assertRef(ref)}`))?.['commit'];
    return isRecord(commit) && typeof commit['id'] === 'string' ? commit['id'] : undefined;
  }

  /**
   * What a failed job means, asked by the address its commit status leads to. Both programs report a canceled one as
   * failed. Only Gitea (since 1.27) has jobs that are allowed to fail; the status of another program means what it says.
   */
  async meaningOfFailedJob(owner: string, repo: string, statusUrl: string | undefined): Promise<FailedJobMeans> {
    const [, runUrl, number] = /^(.*\/actions\/runs\/(\d+))\/jobs\/\d+\/?$/.exec(statusUrl ?? '') ?? [];
    if (!runUrl || !number) return 'failure';
    const repository = `/api/v1/repos/${assertSlug(owner, 'owner')}/${assertSlug(repo, 'repository')}`;
    const read = async (path: string): Promise<Record<string, unknown>> => {
      try {
        const found = await this.request<unknown>(`${repository}/${path}`);
        return isRecord(found) ? found : {};
      } catch (err) {
        if (isNotReadable(err)) return {};
        throw err;
      }
    };
    const isCanceled = (run: Record<string, unknown>): boolean => run['status'] === 'cancelled' || run['conclusion'] === 'cancelled';
    const run = await read(`actions/runs/${number}`);
    const { path, head_sha: commit } = run;
    if (typeof path !== 'string' || !isSamePage(run['html_url'], runUrl)) {
      // Forgejo counts the runs in its addresses in another way than in its API, which can look one up by that number.
      const { workflow_runs: runs } = await read(`actions/runs?run_number=${number}`);
      return Array.isArray(runs) && runs.filter(isRecord).some((one) => isSamePage(one['html_url'], runUrl) && isCanceled(one)) ? 'canceled' : 'failure';
    }
    if (isCanceled(run)) return 'canceled';
    return meaningOfFailedJob({
      ...(run['status'] === 'completed' ? { passed: run['conclusion'] === 'success' } : {}),
      workflow: async () => (typeof commit === 'string' ? this.workflowText(repository, path.split('@')[0] ?? '', commit) : undefined),
    });
  }

  private async workflowText(repository: string, file: string, commit: string): Promise<string | undefined> {
    for (const folder of ['.gitea/workflows', '.github/workflows']) {
      try {
        const entry = await this.request<unknown>(`${repository}/contents/${folder}/${encodeURIComponent(file)}?ref=${encodeURIComponent(commit)}`);
        if (isRecord(entry) && typeof entry['content'] === 'string') return Buffer.from(entry['content'], 'base64').toString('utf8');
      } catch (err) {
        if (!isNotReadable(err)) throw err;
      }
    }
    return undefined;
  }

  async listIssues(owner: string, repo: string, state: ForgejoListState = 'open'): Promise<ForgejoIssue[]> {
    return [...(await this.pageOfIssues(owner, repo, state)).items];
  }

  /** One page of the issues, or without a cursor all of them. */
  async pageOfIssues(owner: string, repo: string, state: ForgejoListState = 'open', cursor?: string): Promise<ListPage<ForgejoIssue>> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repository');
    if (typeof state !== 'string' || !FORGEJO_STATES.has(state)) {
      throw new Error(`Invalid Forgejo issue state: "${String(state)}"`);
    }
    return this.pageOfList(`/api/v1/repos/${o}/${r}/issues`, { state, type: 'issues', limit: '50' }, cursor, issueOf);
  }

  async createIssue(input: { readonly owner: string; readonly repo: string; readonly title: string; readonly body?: string | undefined }): Promise<ForgejoIssue> {
    const made = await this.request<unknown>(`/api/v1/repos/${assertSlug(input.owner, 'owner')}/${assertSlug(input.repo, 'repository')}/issues`, {
      method: 'POST',
      body: { title: input.title, ...(input.body !== undefined ? { body: input.body } : {}) },
    });
    return issueOf(isRecord(made) ? made : {});
  }
}

const issueOf = (row: Record<string, unknown>): ForgejoIssue => ({
  number: Number(row['number'] ?? 0),
  title: String(row['title'] ?? ''),
  state: String(row['state'] ?? ''),
  url: String(row['html_url'] ?? ''),
});

export interface ForgejoModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly findRepository?: RepositoryFinder | undefined;
}

export function createForgejoModule(
  service = new ForgejoService(),
  options?: ForgejoModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-forgejo',
      name: 'Forgejo / Gitea Forge',
      version: '4.7.2',
      kind: 'forge',
      description: 'Forgejo and Gitea pull requests, commit status checks, and issues via REST API v1',
      capabilities: ['forgejo.prs.list', 'forgejo.prs.create', 'forgejo.mainBranch.get', 'forgejo.checks.get', 'forgejo.issues.list', 'forgejo.issues.create'],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your Forgejo account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
        options?.exposure?.record(sid, 'forgejo', origin);
        options?.taintLedger?.recordRead(sid, 'forgejo', origin, text);
      };
      ctx.registerRpc({
        method: 'forgejo.prs.list',
        riskClass: 'network',
        description: 'List Forgejo pull requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: pullRequests, nextCursor } = await service.until(call?.signal).pageOfPullRequests(p.owner, p.repo, p.state ?? 'open', p.cursor);
          if (pullRequests.length > 0) {
            const summary = pullRequests
              .map((pr) => `#${pr.number} [${pr.state}] ${pr.title} (${pr.headRef}->${pr.baseRef}) ${pr.url}`)
              .join('\n');
            recordRead(sid, `forgejo:${p.owner.trim()}/${p.repo.trim()}`, summary);
          }
          return { pullRequests, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'forgejo.prs.create',
        riskClass: 'network',
        description: 'Create a Forgejo pull request',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          title: z.string().trim().min(1).max(512),
          head: z.string().trim().min(1).max(256),
          base: z.string().trim().min(1).max(256),
          body: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createPullRequest(p);
        },
      });
      ctx.registerRpc({
        method: 'forgejo.mainBranch.get',
        riskClass: 'network',
        description: 'Read which branch of a Forgejo repository changes go into unless another one is named',
        inputSchema: z.object({ owner: z.string().min(1).max(100), repo: z.string().min(1).max(100) }),
        handler: async (p, call) => {
          chats.ofCall();
          return { mainBranch: await service.until(call?.signal).mainBranch(p.owner, p.repo) };
        },
      });
      ctx.registerRpc({
        method: 'forgejo.checks.get',
        riskClass: 'network',
        description: 'What has checked the newest commit of a branch at Forgejo, or without ref of the main branch',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          ref: z.string().min(1).max(200).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const checks = await service.until(call?.signal).getCommitChecks(p.owner, p.repo, p.ref);
          if (checks.length > 0) {
            const summary = checks
              .map((c) => `${c.context} [${c.status}] ${c.description}${c.targetUrl ? ` ${c.targetUrl}` : ''}`)
              .join('\n');
            recordRead(sid, `forgejo:checks:${p.owner.trim()}/${p.repo.trim()}`, summary);
          }
          return { checks };
        },
      });
      ctx.registerRpc({
        method: 'forgejo.issues.list',
        riskClass: 'network',
        description: 'List Forgejo repository issues: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: issues, nextCursor } = await service.until(call?.signal).pageOfIssues(p.owner, p.repo, p.state ?? 'open', p.cursor);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `#${iss.number} [${iss.state}] ${iss.title} ${iss.url}`)
              .join('\n');
            recordRead(sid, `forgejo:issues:${p.owner.trim()}/${p.repo.trim()}`, summary);
          }
          return { issues, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'forgejo.issues.create',
        riskClass: 'network',
        description: 'Create an issue in a Forgejo repository',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          title: z.string().trim().min(1).max(512),
          body: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerTool?.({
        name: 'forgejo_prs',
        isRepeatable: true,
        description: 'List Forgejo/Gitea pull requests, 50 at a time: of the project you work in, or of another one with owner and repo.',
        riskClass: 'network',
        inputSchema: z.object({
          owner: z.string().min(1).max(100).optional(),
          repo: z.string().min(1).max(100).optional(),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => {
          const { owner, repo } = i as { readonly owner?: string; readonly repo?: string };
          return firstChars(`Listing Forgejo PRs${owner && repo ? ` (${owner}/${repo})` : ''}`, 120);
        },
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { owner?: string; repo?: string; state?: ForgejoListState; cursor?: string };
          const { owner, repo } = await nameRepository('forgejo', p, ['owner', 'repo'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfPullRequests(owner, repo, p.state ?? 'open', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.number} [${x.state}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          recordRead(chat.sessionId, `forgejo:${owner.trim()}/${repo.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });
    },
  });
}
