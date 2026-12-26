import { z } from 'zod';
import { defineModule, type GoodVibesModule, type ListPage, readListPage, sayMorePages } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  meaningOfFailedJob,
  nextPageQuery,
  pageQuery,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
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
const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;
const FORGEJO_STATES: ReadonlySet<string> = new Set(['open', 'closed', 'all']);
const MAX_FJ_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_CHECK_PAGES = 20;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function assertResolvedToken(raw: string | undefined, envKey: string): string {
  if (raw !== undefined && /[\r\n\0]/.test(raw)) {
    throw new Error(`${envKey} contains invalid control characters`);
  }
  const token = raw?.trim();
  if (!token) throw new Error(`${envKey} is not configured`);
  if (UNRESOLVED_TOKEN_REF_RE.test(token)) {
    throw new Error(`${envKey} contains an unresolved secret reference`);
  }
  return token;
}

function assertSlug(raw: string, label: string): string {
  const s = raw.trim();
  if (!SLUG_RE.test(s) || s === '.' || s === '..') {
    throw new Error(`Invalid Forgejo ${label}: "${raw}"`);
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
    throw new Error(`Invalid git ref: "${raw}"`);
  }
  return encodeURIComponent(s);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/** It is not there, or the token may not read it. */
function isNotReadable(err: unknown): boolean {
  return err instanceof Error && /HTTP 40[34]$/.test(err.message);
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
    throw new Error('FORGEJO_API_BASE contains invalid control characters');
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error('FORGEJO_API_BASE contains an unresolved secret reference');
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Forgejo API base');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(`Refusing to send Forgejo token over cleartext http:// to public host "${host}"; use https://`);
    }
  }
  return safe;
}

export interface ForgejoServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
}

export class ForgejoService {
  constructor(
    private readonly fetchImpl: ForgejoFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: ForgejoServiceOptions,
  ) {}

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateForgejoBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Forgejo API base', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** `readPage` picks what is needed out of a page of a list. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
    readPage?: (json: unknown, headers: Headers) => T,
  ): Promise<T> {
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('FORGEJO_API_BASE'));
    const vaultHasToken = Boolean(this.options?.hasVaultKey?.('FORGEJO_TOKEN'));
    const rawVaultBase = this.options?.vaultSecretResolver?.('FORGEJO_API_BASE');
    const rawEnvBase = this.env['FORGEJO_API_BASE'];
    const rawVaultToken = this.options?.vaultSecretResolver?.('FORGEJO_TOKEN');
    const rawEnvToken = this.env['FORGEJO_TOKEN'];
    if (rawVaultBase !== undefined && /[\r\n\0]/.test(rawVaultBase)) {
      throw new Error('FORGEJO_API_BASE contains invalid control characters');
    }
    if (rawVaultToken !== undefined && /[\r\n\0]/.test(rawVaultToken)) {
      throw new Error('FORGEJO_TOKEN contains invalid control characters');
    }
    const vaultBase = rawVaultBase?.trim();
    const envBase = rawEnvBase?.trim();
    const vaultToken = rawVaultToken?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error('FORGEJO_API_BASE is configured in the vault but could not be resolved (check external secret provider)');
    }
    if (vaultHasToken && !vaultToken) {
      throw new Error('FORGEJO_TOKEN is configured in the vault but could not be resolved (check external secret provider)');
    }
    const tokenFromVault = Boolean(vaultToken);
    if (!tokenFromVault && !vaultBase && rawEnvBase !== undefined && /[\r\n\0]/.test(rawEnvBase)) {
      throw new Error('FORGEJO_API_BASE contains invalid control characters');
    }
    if (!vaultBase && !envBase) throw new Error('FORGEJO_API_BASE is not configured');
    if (tokenFromVault && !vaultBase && envBase) {
      throw new Error(
        'Refusing to send vault-stored FORGEJO_TOKEN to ambient process.env FORGEJO_API_BASE; store FORGEJO_API_BASE in the encrypted vault.',
      );
    }
    const rawBase = tokenFromVault ? rawVaultBase : (vaultBase ? rawVaultBase : rawEnvBase);
    if (!rawBase?.trim()) throw new Error('FORGEJO_API_BASE is not configured');
    const token = assertResolvedToken(tokenFromVault ? rawVaultToken : rawEnvToken, 'FORGEJO_TOKEN');
    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(
            `Refusing to send Forgejo token over cleartext http:// to public host "${dest.url.hostname}"; use https://`,
          );
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `token ${token}`,
        'content-type': 'application/json',
      };
      const bodyStr = init?.body !== undefined ? JSON.stringify(init.body) : undefined;
      const signal = AbortSignal.timeout(15_000);
      const resp = this.fetchImpl === fetch && dest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
            method: init?.method ?? 'GET',
            headers,
            signal,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          })
        : await this.fetchImpl(targetUrl.toString(), {
            method: init?.method ?? 'GET',
            redirect: 'error',
            headers,
            signal,
            ...(bodyStr !== undefined ? { body: bodyStr } : {}),
          });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Forgejo API redirect rejected: HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Forgejo API failed: HTTP ${resp.status}`);
      }
      const json = await readBoundedJsonStrict(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_FJ_RESPONSE_BYTES, 'Forgejo response');
      return readPage ? readPage(json, resp.headers) : json as T;
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  async listPullRequests(owner: string, repo: string, state: ForgejoListState = 'open'): Promise<ForgejoPullRequest[]> {
    return [...(await this.pageOfPullRequests(owner, repo, state)).items];
  }

  /** One page of the pull requests, or without a cursor all of them. */
  async pageOfPullRequests(owner: string, repo: string, state: ForgejoListState = 'open', cursor?: string): Promise<ListPage<ForgejoPullRequest>> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repo');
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
    const r = assertSlug(input.repo, 'repo');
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

  async getCommitChecks(owner: string, repo: string, ref: string): Promise<ForgejoCommitCheck[]> {
    const o = assertSlug(owner, 'owner');
    const r = assertSlug(repo, 'repo');
    const safeRef = assertRef(ref);
    const statuses: Record<string, unknown>[] = [];
    let commit: string | undefined;
    // Forgejo hands them out in pages of 30 or, asked for more, 50.
    for (let page = 1; page <= MAX_CHECK_PAGES; page += 1) {
      const data = await this.request<unknown>(`/api/v1/repos/${o}/${r}/commits/${safeRef}/status?limit=50&page=${page}`);
      if (isRecord(data) && typeof data['sha'] === 'string') commit = data['sha'];
      const batch = isRecord(data) && Array.isArray(data['statuses']) ? data['statuses'].filter(isRecord) : [];
      const known = new Set(statuses.map((s) => s['context']));
      const added = batch.filter((s) => !known.has(s['context']));
      statuses.push(...added);
      if (batch.length < 30 || added.length === 0) break;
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
    const repository = `/api/v1/repos/${assertSlug(owner, 'owner')}/${assertSlug(repo, 'repo')}`;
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
   * What a failed job means, asked by the address its commit status leads to. Only Gitea (since 1.27) has jobs that are
   * allowed to fail; at Forgejo, and for the status of another program, a failure is one.
   */
  async meaningOfFailedJob(owner: string, repo: string, statusUrl: string | undefined): Promise<FailedJobMeans> {
    const [, runUrl, runId] = /^(.*\/actions\/runs\/(\d+))\/jobs\/\d+\/?$/.exec(statusUrl ?? '') ?? [];
    if (!runUrl || !runId) return 'failure';
    const repository = `/api/v1/repos/${assertSlug(owner, 'owner')}/${assertSlug(repo, 'repo')}`;
    let run: unknown;
    try {
      run = await this.request<unknown>(`${repository}/actions/runs/${runId}`);
    } catch (err) {
      if (isNotReadable(err)) return 'failure';
      throw err;
    }
    // Forgejo counts the runs in its addresses in another way than in its API, and names no workflow file here.
    if (!isRecord(run) || typeof run['path'] !== 'string' || !isSamePage(run['html_url'], runUrl)) return 'failure';
    const file = run['path'].split('@')[0] ?? '';
    const commit = run['head_sha'];
    return meaningOfFailedJob({
      ...(run['status'] === 'completed' ? { passed: run['conclusion'] === 'success' } : {}),
      workflow: async () => (typeof commit === 'string' ? this.workflowText(repository, file, commit) : undefined),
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
    const r = assertSlug(repo, 'repo');
    if (typeof state !== 'string' || !FORGEJO_STATES.has(state)) {
      throw new Error(`Invalid Forgejo issue state: "${String(state)}"`);
    }
    return this.pageOfList(`/api/v1/repos/${o}/${r}/issues`, { state, type: 'issues', limit: '50' }, cursor, (row) => ({
      number: Number(row['number'] ?? 0),
      title: String(row['title'] ?? ''),
      state: String(row['state'] ?? ''),
      url: String(row['html_url'] ?? ''),
    }));
  }
}

export interface ForgejoModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export function createForgejoModule(
  service = new ForgejoService(),
  options?: ForgejoModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-forgejo',
      name: 'Forgejo / Gitea Forge',
      version: '4.4.0',
      kind: 'forge',
      description: 'Forgejo and Gitea pull requests, commit status checks, and issues via REST API v1',
      capabilities: ['forgejo.prs.list', 'forgejo.prs.create', 'forgejo.checks.get', 'forgejo.issues.list'],
    },
    setup(ctx) {
      const isVerifiedSession = (sid: string): boolean =>
        Boolean(options?.isKnownSession?.(sid));
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        const normalized = sessionId !== undefined ? sessionId.trim() : undefined;
        if (sessionId !== undefined && !normalized) {
          throw new Error('sessionId cannot be empty or whitespace-only.');
        }
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() || undefined;
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        if (options?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Forgejo credentials.`,
          );
        }
        if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession && !isVerifiedSession(sid)) return;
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
        handler: async (p) => {
          const sid = assertOwnerSession('forgejo.prs.list', p.sessionId);
          const { items: pullRequests, nextCursor } = await service.pageOfPullRequests(p.owner, p.repo, p.state ?? 'open', p.cursor);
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
          assertOwnerSession('forgejo.prs.create', p.sessionId);
          return service.createPullRequest(p);
        },
      });
      ctx.registerRpc({
        method: 'forgejo.checks.get',
        riskClass: 'network',
        description: 'Fetch Forgejo commit status checks',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          ref: z.string().min(1).max(200),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('forgejo.checks.get', p.sessionId);
          const checks = await service.getCommitChecks(p.owner, p.repo, p.ref);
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
        handler: async (p) => {
          const sid = assertOwnerSession('forgejo.issues.list', p.sessionId);
          const { items: issues, nextCursor } = await service.pageOfIssues(p.owner, p.repo, p.state ?? 'open', p.cursor);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `#${iss.number} [${iss.state}] ${iss.title} ${iss.url}`)
              .join('\n');
            recordRead(sid, `forgejo:issues:${p.owner.trim()}/${p.repo.trim()}`, summary);
          }
          return { issues, nextCursor };
        },
      });
      ctx.registerTool?.({
        name: 'forgejo_prs',
        description: 'List Forgejo/Gitea pull requests for owner/repo, 50 at a time.',
        riskClass: 'network',
        inputSchema: z.object({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          state: z.enum(['open', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) =>
          `Listing Forgejo PRs (${(i as { owner?: string; repo?: string }).owner ?? ''}/${(i as { repo?: string }).repo ?? ''})`
            .slice(0, 120),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused forgejo_prs: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused forgejo_prs: non-owner / peer-exposed session cannot access owner Forgejo credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused forgejo_prs: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { owner: string; repo: string; state?: ForgejoListState; cursor?: string };
          const page = await service.pageOfPullRequests(p.owner, p.repo, p.state ?? 'open', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.number} [${x.state}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          if (effectiveSessionId) {
            recordRead(effectiveSessionId, `forgejo:${p.owner.trim()}/${p.repo.trim()}`, output);
          }
          return { output, detail: `${prs.length} PRs` };
        },
      });
    },
  });
}
