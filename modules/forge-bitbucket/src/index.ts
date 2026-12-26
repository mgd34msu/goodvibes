import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  addressNotSaved,
  cantBe,
  cantBeRead,
  defineModule,
  type GoodVibesModule,
  hasLineBreak,
  type ListPage,
  nameRepository,
  notEncrypted,
  notEntered,
  readListPage,
  type RepositoryFinder,
  sayMorePages,
  serviceMoved,
  ServiceRefusedError,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  pageQuery,
  pinnedHttpRequestAnyAddress,
  queryOfLink,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface BitbucketPullRequest {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly author: string;
}

export interface BitbucketIssue {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly reporter: string;
}

export interface BitbucketSecretStorePort {
  get?(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
}

type BitbucketPullRequestState = 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | 'ALL';

export type BitbucketFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SLUG_RE = /^[A-Za-z0-9._-]{1,100}$/;
const BITBUCKET_PR_STATES: ReadonlySet<string> = new Set(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']);
const BITBUCKET_ISSUE_STATES: ReadonlySet<string> = new Set([
  'new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all',
]);
/** What "open" stands for. At Bitbucket every issue starts as "new". */
const OPEN_ISSUE_STATES = ['new', 'open', 'on hold'] as const;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_BB_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertSlug(raw: string, label: string): string {
  const s = raw.trim();
  if (!SLUG_RE.test(s) || s === '.' || s === '..') {
    throw new Error(cantBe(raw, label, 'Bitbucket'));
  }
  return encodeURIComponent(s);
}

function assertResolvedToken(raw: string | undefined, envKey: string): string {
  if (raw !== undefined && /[\r\n\0]/.test(raw)) {
    throw new Error(hasLineBreak(envKey));
  }
  const token = raw?.trim();
  if (!token) throw new Error(notEntered(envKey));
  if (UNRESOLVED_TOKEN_REF_RE.test(token)) {
    throw new Error(cantBeRead(envKey));
  }
  return token;
}

function validateBitbucketBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(hasLineBreak('BITBUCKET_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error(cantBeRead('BITBUCKET_API_BASE'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Bitbucket API base');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(notEncrypted('BITBUCKET_TOKEN', host));
    }
  }
  return safe;
}

/**
 * Verify Bitbucket `X-Hub-Signature` (`sha256=<hex>`) using constant-time HMAC-SHA256 comparison.
 */
export function verifyBitbucketWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string,
): boolean {
  const cleanSecret = secret.trim();
  const cleanHeader = signatureHeader.trim();
  if (!cleanSecret || !cleanHeader) return false;
  const lower = cleanHeader.toLowerCase();
  if (!lower.startsWith('sha256=')) return false;
  const providedHex = cleanHeader.slice('sha256='.length).trim();
  if (!HEX_64_RE.test(providedHex)) return false;
  const expectedHex = createHmac('sha256', cleanSecret).update(rawBody, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(providedHex, 'hex');
  if (expectedBuf.length !== providedBuf.length) return false;
  return timingSafeEqual(expectedBuf, providedBuf);
}

export interface BitbucketForgeServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly secretStore?: BitbucketSecretStorePort | undefined;
  readonly apiBase?: string | undefined;
}

export class BitbucketForgeService {
  private configuredApiBase?: string | undefined;

  constructor(
    private readonly fetchImpl: BitbucketFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: BitbucketForgeServiceOptions,
  ) {
    if (options?.apiBase) {
      this.configuredApiBase = validateBitbucketBaseUrl(options.apiBase);
    }
  }

  configure(input: {
    readonly token?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredToken: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    let configuredToken = false;
    let configuredWebhookSecret = false;
    if (input.token !== undefined) {
      const cleanToken = assertResolvedToken(input.token, 'BITBUCKET_TOKEN');
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_TOKEN');
      secrets.set('BITBUCKET_TOKEN', cleanToken, 'daemon-needed');
      configuredToken = true;
    }
    if (input.webhookSecret !== undefined) {
      const cleanSecret = assertResolvedToken(input.webhookSecret, 'BITBUCKET_WEBHOOK_SECRET');
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_WEBHOOK_SECRET');
      secrets.set('BITBUCKET_WEBHOOK_SECRET', cleanSecret, 'daemon-needed');
      configuredWebhookSecret = true;
    }
    if (input.apiBase !== undefined) {
      const cleanApiBase = validateBitbucketBaseUrl(input.apiBase);
      if (!secrets) throw new Error('Vault secretStore is required to persist BITBUCKET_API_BASE');
      secrets.set('BITBUCKET_API_BASE', cleanApiBase, 'daemon-needed');
      this.configuredApiBase = cleanApiBase;
    }
    return {
      configuredToken,
      configuredWebhookSecret,
      ...(this.configuredApiBase ? { apiBase: this.configuredApiBase } : {}),
    };
  }

  private resolveSecret(key: 'BITBUCKET_TOKEN' | 'BITBUCKET_WEBHOOK_SECRET'): {
    readonly value: string;
    readonly fromVault: boolean;
  } {
    const vaultHas = Boolean(this.options?.hasVaultKey?.(key));
    const rawVault = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver(key)
      : this.options?.secretStore?.get?.(key);
    const rawEnv = this.env[key];
    if (rawVault !== undefined && /[\r\n\0]/.test(rawVault)) {
      throw new Error(hasLineBreak(key));
    }
    const vaultVal = rawVault?.trim();
    if (vaultHas && !vaultVal) {
      throw new Error(cantBeRead(key));
    }
    const fromVault = Boolean(vaultVal);
    const value = assertResolvedToken(fromVault ? rawVault : rawEnv, key);
    return { value, fromVault };
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateBitbucketBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Bitbucket API base', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** `readPage` picks what is needed out of a page of a list. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
    readPage?: (json: unknown) => T,
  ): Promise<T> {
    const { value: token, fromVault: tokenFromVault } = this.resolveSecret('BITBUCKET_TOKEN');
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('BITBUCKET_API_BASE'));
    const rawVaultBase = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver('BITBUCKET_API_BASE')
      : this.options?.secretStore?.get?.('BITBUCKET_API_BASE');
    if (rawVaultBase !== undefined && /[\r\n\0]/.test(rawVaultBase)) {
      throw new Error(hasLineBreak('BITBUCKET_API_BASE'));
    }
    const vaultBase = rawVaultBase?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error(cantBeRead('BITBUCKET_API_BASE'));
    }
    const rawEnvBase = this.env['BITBUCKET_API_BASE'];
    const envBase = rawEnvBase?.trim();
    const effectiveConfiguredBase = this.configuredApiBase ?? (vaultBase ? rawVaultBase : undefined);
    if (tokenFromVault && !effectiveConfiguredBase && envBase) {
      throw new Error(addressNotSaved('BITBUCKET_TOKEN', 'BITBUCKET_API_BASE'));
    }
    if (!tokenFromVault && !effectiveConfiguredBase && rawEnvBase !== undefined && /[\r\n\0]/.test(rawEnvBase)) {
      throw new Error(hasLineBreak('BITBUCKET_API_BASE'));
    }
    const selectedRawBase = effectiveConfiguredBase ?? (tokenFromVault ? undefined : rawEnvBase);
    const rawBase = selectedRawBase?.trim() ? selectedRawBase : 'https://api.bitbucket.org/2.0';
    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(notEncrypted('BITBUCKET_TOKEN', dest.url.hostname));
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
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
        throw new Error(serviceMoved('Bitbucket', resp.status));
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new ServiceRefusedError('Bitbucket', resp.status);
      }
      const json = await readBoundedJsonStrict(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_BB_RESPONSE_BYTES, 'Bitbucket response');
      return readPage ? readPage(json) : json as T;
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [token]));
    }
  }

  verifyWebhook(rawBody: string, signatureHeader: string): boolean {
    const { value: secret } = this.resolveSecret('BITBUCKET_WEBHOOK_SECRET');
    return verifyBitbucketWebhookSignature(secret, rawBody, signatureHeader);
  }

  async listPullRequests(
    workspace: string,
    repoSlug: string,
    state: BitbucketPullRequestState = 'OPEN',
  ): Promise<BitbucketPullRequest[]> {
    return [...(await this.pageOfPullRequests(workspace, repoSlug, state)).items];
  }

  /** One page of the pull requests, or without a cursor all of them. */
  async pageOfPullRequests(
    workspace: string,
    repoSlug: string,
    state: BitbucketPullRequestState = 'OPEN',
    cursor?: string,
  ): Promise<ListPage<BitbucketPullRequest>> {
    const ws = assertSlug(workspace, 'workspace');
    const repo = assertSlug(repoSlug, 'repository');
    if (typeof state !== 'string' || !BITBUCKET_PR_STATES.has(state)) {
      throw new Error(`Invalid Bitbucket PR state: "${String(state)}"`);
    }
    // Bitbucket names only the open ones unless it is asked for every state.
    const states = state === 'ALL' ? [...BITBUCKET_PR_STATES].filter((one) => one !== 'ALL') : state;
    return this.pageOfList(`/repositories/${ws}/${repo}/pullrequests`, { state: states, pagelen: '50' }, cursor, (r) => {
      const links = isRecord(r['links']) ? r['links'] : {};
      const html = isRecord(links['html']) ? links['html'] : {};
      const src = isRecord(r['source']) && isRecord(r['source']['branch']) ? r['source']['branch'] : {};
      const dst = isRecord(r['destination']) && isRecord(r['destination']['branch']) ? r['destination']['branch'] : {};
      const author = isRecord(r['author']) ? r['author'] : {};
      return {
        id: Number(r['id'] ?? 0),
        title: String(r['title'] ?? ''),
        state: String(r['state'] ?? ''),
        webUrl: String(html['href'] ?? ''),
        sourceBranch: String(src['name'] ?? ''),
        targetBranch: String(dst['name'] ?? ''),
        author: String(author['display_name'] ?? author['nickname'] ?? ''),
      };
    });
  }

  private async pageOfList<T extends { readonly id: number }>(
    path: string,
    query: Readonly<Record<string, string | readonly string[]>>,
    cursor: string | undefined,
    read: (row: Record<string, unknown>) => T,
  ): Promise<ListPage<T>> {
    return readListPage(cursor, (page) => this.request(`${path}?${pageQuery(query, page)}`, {}, (data) => {
      const answer = isRecord(data) ? data : {};
      return {
        items: (Array.isArray(answer['values']) ? answer['values'].filter(isRecord) : []).map(read),
        nextCursor: typeof answer['next'] === 'string' ? queryOfLink(answer['next']) : undefined,
      };
    }), (item) => item.id);
  }

  async createPullRequest(input: {
    readonly workspace: string;
    readonly repoSlug: string;
    readonly title: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly description?: string | undefined;
  }): Promise<BitbucketPullRequest> {
    const ws = assertSlug(input.workspace, 'workspace');
    const repo = assertSlug(input.repoSlug, 'repository');
    const raw = await this.request<unknown>(`/repositories/${ws}/${repo}/pullrequests`, {
      method: 'POST',
      body: {
        title: input.title,
        source: { branch: { name: input.sourceBranch } },
        destination: { branch: { name: input.targetBranch } },
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    const r = isRecord(raw) ? raw : {};
    const links = isRecord(r['links']) ? r['links'] : {};
    const html = isRecord(links['html']) ? links['html'] : {};
    const src = isRecord(r['source']) && isRecord(r['source']['branch']) ? r['source']['branch'] : {};
    const dst = isRecord(r['destination']) && isRecord(r['destination']['branch']) ? r['destination']['branch'] : {};
    const author = isRecord(r['author']) ? r['author'] : {};
    return {
      id: Number(r['id'] ?? 0),
      title: String(r['title'] ?? input.title),
      state: String(r['state'] ?? 'OPEN'),
      webUrl: String(html['href'] ?? ''),
      sourceBranch: String(src['name'] ?? input.sourceBranch),
      targetBranch: String(dst['name'] ?? input.targetBranch),
      author: String(author['display_name'] ?? author['nickname'] ?? ''),
    };
  }

  async listIssues(workspace: string, repoSlug: string, state = 'open'): Promise<BitbucketIssue[]> {
    return [...(await this.pageOfIssues(workspace, repoSlug, state)).items];
  }

  /** One page of the issues, or without a cursor all of them. */
  async pageOfIssues(workspace: string, repoSlug: string, state = 'open', cursor?: string): Promise<ListPage<BitbucketIssue>> {
    const ws = assertSlug(workspace, 'workspace');
    const repo = assertSlug(repoSlug, 'repository');
    const normalizedState = state.trim().toLowerCase();
    if (!BITBUCKET_ISSUE_STATES.has(normalizedState)) {
      throw new Error(`Invalid Bitbucket issue state: "${state}"`);
    }
    const states = normalizedState === 'open' ? OPEN_ISSUE_STATES : [normalizedState];
    const query = { q: normalizedState === 'all' ? [] : states.map((name) => `state="${name}"`).join(' OR '), pagelen: '50' };
    return this.pageOfList(`/repositories/${ws}/${repo}/issues`, query, cursor, (r) => {
      const links = isRecord(r['links']) ? r['links'] : {};
      const html = isRecord(links['html']) ? links['html'] : {};
      const reporter = isRecord(r['reporter']) ? r['reporter'] : {};
      return {
        id: Number(r['id'] ?? 0),
        title: String(r['title'] ?? ''),
        state: String(r['state'] ?? ''),
        webUrl: String(html['href'] ?? ''),
        reporter: String(reporter['display_name'] ?? reporter['nickname'] ?? ''),
      };
    });
  }
}

export interface BitbucketModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly findRepository?: RepositoryFinder | undefined;
}

/** What the call of a tool says it works on, when the repository is named. */
const labelOf = (what: string, input: unknown): string => {
  const { workspace, repoSlug } = input as { readonly workspace?: string; readonly repoSlug?: string };
  return `Listing Bitbucket ${what}${workspace && repoSlug ? ` (${workspace}/${repoSlug})` : ''}`.slice(0, 120);
};

export function createBitbucketForgeModule(
  service = new BitbucketForgeService(),
  options?: BitbucketModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-bitbucket',
      name: 'Bitbucket Forge',
      version: '4.4.0',
      kind: 'forge',
      description: 'Bitbucket Cloud/Server pull requests, issues, and HMAC-SHA256 webhook verification via REST API 2.0',
      capabilities: [
        'bitbucket.prs.list',
        'bitbucket.prs.create',
        'bitbucket.issues.list',
        'bitbucket.webhooks.verify',
        'bitbucket.configure',
      ],
    },
    setup(ctx) {
      const isVerifiedSession = (sid: string): boolean => Boolean(options?.isKnownSession?.(sid));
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Bitbucket credentials.`,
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
        options?.exposure?.record(sid, 'bitbucket', origin);
        options?.taintLedger?.recordRead(sid, 'bitbucket', origin, text);
      };

      ctx.registerRpc({
        method: 'bitbucket.prs.list',
        riskClass: 'network',
        description: 'List Bitbucket repository pull requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.prs.list', p.sessionId);
          const { items: pullRequests, nextCursor } = await service.pageOfPullRequests(p.workspace, p.repoSlug, p.state ?? 'OPEN', p.cursor);
          if (pullRequests.length > 0) {
            const summary = pullRequests
              .map((pr) => `#${pr.id} [${pr.state}] ${pr.title} (${pr.sourceBranch}->${pr.targetBranch}) ${pr.webUrl}`)
              .join('\n');
            recordRead(sid, `bitbucket:${p.workspace.trim()}/${p.repoSlug.trim()}`, summary);
          }
          return { pullRequests, nextCursor };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.prs.create',
        riskClass: 'network',
        description: 'Create a Bitbucket pull request',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          title: z.string().trim().min(1).max(512),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('bitbucket.prs.create', p.sessionId);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.issues.list',
        riskClass: 'network',
        description: 'List Bitbucket repository issues: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100),
          repoSlug: z.string().min(1).max(100),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('bitbucket.issues.list', p.sessionId);
          const { items: issues, nextCursor } = await service.pageOfIssues(p.workspace, p.repoSlug, p.state ?? 'open', p.cursor);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `#${iss.id} [${iss.state}] ${iss.title} ${iss.webUrl}`)
              .join('\n');
            recordRead(sid, `bitbucket:issues:${p.workspace.trim()}/${p.repoSlug.trim()}`, summary);
          }
          return { issues, nextCursor };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.webhooks.verify',
        riskClass: 'admin',
        description: 'Verify Bitbucket X-Hub-Signature HMAC-SHA256 webhook signature',
        inputSchema: z.object({
          rawBody: z.string(),
          signatureHeader: z.string().min(1),
        }),
        handler: async (p) => {
          assertOwnerSession('bitbucket.webhooks.verify');
          return { valid: service.verifyWebhook(p.rawBody, p.signatureHeader) };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.configure',
        riskClass: 'admin',
        description: 'Persist Bitbucket credentials to encrypted vault and optional custom API base',
        inputSchema: z.object({
          token: z.string().min(1).max(4_096).optional(),
          webhookSecret: z.string().min(1).max(4_096).optional(),
          apiBase: z.string().url().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('bitbucket.configure', p.sessionId);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_prs',
        description: 'List Bitbucket pull requests, 50 at a time: of the project you work in, or of another one with workspace and repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100).optional(),
          repoSlug: z.string().min(1).max(100).optional(),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('PRs', i),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bitbucket_prs: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bitbucket_prs: non-owner / peer-exposed session cannot access owner Bitbucket credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bitbucket_prs: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { workspace?: string; repoSlug?: string; state?: BitbucketPullRequestState; cursor?: string };
          const { workspace, repoSlug } = await nameRepository('bitbucket', p, ['workspace', 'repoSlug'], toolCtx.cwd, options?.findRepository);
          const page = await service.pageOfPullRequests(workspace, repoSlug, p.state ?? 'OPEN', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          if (effectiveSessionId) recordRead(effectiveSessionId, `bitbucket:${workspace.trim()}/${repoSlug.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_issues',
        description: 'List Bitbucket issues, 50 at a time: of the project you work in, or of another one with workspace and repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(100).optional(),
          repoSlug: z.string().min(1).max(100).optional(),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('issues', i),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused bitbucket_issues: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused bitbucket_issues: non-owner / peer-exposed session cannot access owner Bitbucket credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused bitbucket_issues: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { workspace?: string; repoSlug?: string; state?: string; cursor?: string };
          const { workspace, repoSlug } = await nameRepository('bitbucket', p, ['workspace', 'repoSlug'], toolCtx.cwd, options?.findRepository);
          const page = await service.pageOfIssues(workspace, repoSlug, p.state ?? 'open', p.cursor ?? '');
          const issues = page.items;
          const output = (issues.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no issues)') + sayMorePages(page);
          if (effectiveSessionId) recordRead(effectiveSessionId, `bitbucket:issues:${workspace.trim()}/${repoSlug.trim()}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
