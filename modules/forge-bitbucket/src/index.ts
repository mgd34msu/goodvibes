import { createHmac, timingSafeEqual } from 'node:crypto';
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
  hasToLookLike,
  isBranchName,
  KEEPS_NO_KEYS,
  type ListPage,
  nameRepository,
  notEncrypted,
  readEntered,
  readListPage,
  RefusedError,
  type RepositoryFinder,
  sayMorePages,
  type SecretChanges,
  serviceMoved,
  ServiceRefusedError,
  signInFor,
  SignInNeededError,
  usableKey,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  pageQuery,
  readNeededJson,
  requestFromService,
  resolveSafeServiceDestination,
  serviceRefusal,
  whyServiceFailed,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  type BitbucketCheck,
  type BitbucketPullRequest,
  type BitbucketPullRequestState,
  type BitbucketServer,
  isRow,
  type NewBitbucketPullRequest,
  type Query,
  readBitbucketAddress,
  readCheck,
  type Row,
} from './servers.ts';

export type { BitbucketCheck, BitbucketPullRequest } from './servers.ts';

export interface BitbucketIssue {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly reporter: string;
}

export interface BitbucketSecretStorePort {
  get?(key: string): string | undefined;
  setAll(changes: SecretChanges): void;
}

export type BitbucketFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** A project of a server of one's own has a key of up to 128 characters, and a user's own one starts with `~`. */
const MAX_NAME_CHARS = 128;
const WORKSPACE_RE = /^~?[A-Za-z0-9._-]+$/;
const SLUG_RE = /^[A-Za-z0-9._-]+$/;
const FULL_COMMIT_RE = /^[0-9a-f]{40}$/i;
const BITBUCKET_PR_STATES: ReadonlySet<string> = new Set(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']);
const BITBUCKET_ISSUE_STATES: ReadonlySet<string> = new Set([
  'new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all',
]);
const NO_ISSUES_ANY_MORE = 'Bitbucket has no issues any more. Atlassian took them out in August 2026.';
/** What "open" stands for. At Bitbucket every issue starts as "new". */
const OPEN_ISSUE_STATES = ['new', 'open', 'on hold'] as const;
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_BB_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

const rowOf = (answer: unknown): Row => (isRow(answer) ? answer : {});
const rowsOf = ({ values }: Row): readonly Row[] => (Array.isArray(values) ? values.filter(isRow) : []);

function readIssue(row: Row): BitbucketIssue {
  const reporter = rowOf(row['reporter']);
  return {
    id: Number(row['id'] ?? 0),
    title: String(row['title'] ?? ''),
    state: String(row['state'] ?? ''),
    webUrl: String(rowOf(rowOf(row['links'])['html'])['href'] ?? ''),
    reporter: String(reporter['display_name'] ?? reporter['nickname'] ?? ''),
  };
}

function assertSlug(raw: string, label: 'workspace' | 'repository'): string {
  const s = raw.trim();
  if (!(label === 'workspace' ? WORKSPACE_RE : SLUG_RE).test(s) || s.length > MAX_NAME_CHARS || /^~?\.\.?$/.test(s)) {
    throw new Error(cantBe(raw, label, 'Bitbucket'));
  }
  return encodeURIComponent(s);
}

function validateBitbucketBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('BITBUCKET_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('BITBUCKET_API_BASE'));
  }
  if (!URL.canParse(raw.trim())) throw new SignInNeededError(hasToLookLike('BITBUCKET_API_BASE'));
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Bitbucket');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('BITBUCKET_TOKEN', host));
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
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly secretStore?: BitbucketSecretStorePort | undefined;
  readonly stop?: AbortSignal | undefined;
}

/** Which Bitbucket is asked, and with which token. */
interface Access extends BitbucketServer {
  readonly token: string;
}

export class BitbucketForgeService {
  constructor(
    private readonly fetchImpl: BitbucketFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: BitbucketForgeServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. */
  until(stop: AbortSignal | undefined): BitbucketForgeService {
    return stop ? new BitbucketForgeService(this.fetchImpl, this.env, { ...this.options, stop }) : this;
  }

  configure(input: {
    readonly token?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredToken: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    if (!secrets) throw new Error(KEEPS_NO_KEYS);
    const token = input.token === undefined ? undefined : usableKey(input.token, 'BITBUCKET_TOKEN');
    const webhookSecret = input.webhookSecret === undefined ? undefined : usableKey(input.webhookSecret, 'BITBUCKET_WEBHOOK_SECRET');
    const apiBase = input.apiBase === undefined ? undefined : validateBitbucketBaseUrl(input.apiBase);
    secrets.setAll({ BITBUCKET_TOKEN: token, BITBUCKET_WEBHOOK_SECRET: webhookSecret, BITBUCKET_API_BASE: apiBase });
    return {
      configuredToken: token !== undefined,
      configuredWebhookSecret: webhookSecret !== undefined,
      ...(apiBase !== undefined ? { apiBase } : {}),
    };
  }

  private get entered(): EnteredKeys {
    const { vaultSecretResolver, hasVaultKey, outsideKey, secretStore } = this.options ?? {};
    return { env: this.env, saved: vaultSecretResolver ?? ((key) => secretStore?.get?.(key)), isSaved: hasVaultKey, outsideKey };
  }

  private access(): Access {
    const { token, address } = signInFor('BITBUCKET_TOKEN', this.entered);
    return { token, ...readBitbucketAddress(validateBitbucketBaseUrl(address)) };
  }

  private async resolveDestination(base: string): Promise<ResolvedDestination> {
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(base, 'the address of Bitbucket', { dnsLookupFn: this.options?.dnsLookupFn, signal: this.options?.stop });
    }
    return { url: new URL(base), addresses: [] };
  }

  /** `readPage` picks what is needed out of a page of a list. */
  private async request<T>(
    { token, base }: Access,
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
    readPage?: (json: unknown) => T,
  ): Promise<T> {
    try {
      const dest = await this.resolveDestination(base);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('BITBUCKET_TOKEN', dest.url.hostname));
        }
      }
      const targetUrl = new URL(`${base}${path}`);
      const headers: Record<string, string> = {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      };
      const resp = await requestFromService('Bitbucket', targetUrl, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Bitbucket', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('Bitbucket', resp, (said) => redactKnownValues(said, [token]));
      const json = await readNeededJson(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_BB_RESPONSE_BYTES, 'Bitbucket');
      return readPage ? readPage(json) : json as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method === 'POST'), [token]));
    }
  }

  verifyWebhook(rawBody: string, signatureHeader: string): boolean {
    const { value } = readEntered('BITBUCKET_WEBHOOK_SECRET', this.entered);
    return verifyBitbucketWebhookSignature(usableKey(value, 'BITBUCKET_WEBHOOK_SECRET', this.options?.outsideKey), rawBody, signatureHeader);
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
    if (typeof state !== 'string' || !BITBUCKET_PR_STATES.has(state)) {
      throw new Error(`Invalid Bitbucket PR state: "${String(state)}"`);
    }
    const { access, repository } = this.at(workspace, repoSlug);
    const query = access.kind.pullRequestsWith(state);
    if (!query) return { items: [] };
    return this.pageOfList(access, `${repository}/${access.kind.pullRequests}`, query, cursor, access.kind.readPullRequest, ({ id }) => id);
  }

  private at(workspace: string, repoSlug: string): { readonly access: Access; readonly repository: string } {
    const names = [assertSlug(workspace, 'workspace'), assertSlug(repoSlug, 'repository')] as const;
    const access = this.access();
    return { access, repository: access.kind.repository(...names) };
  }

  private async pageOfList<T>(
    access: Access,
    path: string,
    query: Query,
    cursor: string | undefined,
    read: (row: Row) => T,
    idOf: (item: T) => string | number,
  ): Promise<ListPage<T>> {
    return readListPage(cursor, (page) => this.request(access, `${path}?${pageQuery(query, page)}`, {}, (data) => {
      const answer = rowOf(data);
      return { items: rowsOf(answer).map(read), nextCursor: access.kind.nextPage(answer) };
    }), idOf);
  }

  async createPullRequest(input: NewBitbucketPullRequest): Promise<BitbucketPullRequest> {
    const { access, repository } = this.at(input.workspace, input.repoSlug);
    const { pullRequests, newPullRequest, readPullRequest } = access.kind;
    return this.request(access, `${repository}/${pullRequests}`, { method: 'POST', body: newPullRequest(input) }, (made) => readPullRequest(rowOf(made)));
  }

  async listIssues(workspace: string, repoSlug: string, state = 'open'): Promise<BitbucketIssue[]> {
    return [...(await this.pageOfIssues(workspace, repoSlug, state)).items];
  }

  /** One page of the issues, or without a cursor all of them. */
  async pageOfIssues(workspace: string, repoSlug: string, state = 'open', cursor?: string): Promise<ListPage<BitbucketIssue>> {
    const normalizedState = state.trim().toLowerCase();
    if (!BITBUCKET_ISSUE_STATES.has(normalizedState)) {
      throw new Error(`Invalid Bitbucket issue state: "${state}"`);
    }
    const { access, repository } = this.at(workspace, repoSlug);
    if (!access.kind.hasIssues) throw new RefusedError('NOT_ON_THIS_SERVER', 'Bitbucket has no issues on a server of your own.');
    const states = normalizedState === 'open' ? OPEN_ISSUE_STATES : [normalizedState];
    const query = { q: normalizedState === 'all' ? [] : states.map((name) => `state="${name}"`).join(' OR '), pagelen: '50' };
    try {
      return await this.pageOfList(access, `${repository}/issues`, query, cursor, readIssue, ({ id }) => id);
    } catch (err) {
      if (err instanceof ServiceRefusedError && err.status === 410) throw new RefusedError('NOT_ON_THIS_SERVER', NO_ISSUES_ANY_MORE);
      if (!(await this.isMissingIn(access, repository, err, [404]))) throw err;
      throw new RefusedError('NOT_ON_THIS_SERVER', `${workspace.trim()}/${repoSlug.trim()} has no issues at Bitbucket.`);
    }
  }

  /** Bitbucket answers the same for what a repository doesn't have and for one that the token may not see. */
  private async isMissingIn(access: Access, repository: string, err: unknown, statuses: readonly number[]): Promise<boolean> {
    if (!(err instanceof ServiceRefusedError) || !statuses.includes(err.status)) return false;
    try {
      await this.request(access, repository);
      return true;
    } catch (refusal) {
      if (refusal instanceof ServiceRefusedError) return false;
      throw refusal;
    }
  }

  /** What has checked the newest commit of a branch, or of the main one when none is named. */
  async getChecks(workspace: string, repoSlug: string, ref?: string): Promise<readonly BitbucketCheck[]> {
    const named = ref?.trim() || undefined;
    if (named !== undefined && !isBranchName(named)) throw new Error(cantBe(named, 'branch', 'Bitbucket'));
    const { access, repository } = this.at(workspace, repoSlug);
    const commit = named !== undefined && FULL_COMMIT_RE.test(named) ? named : await this.newestCommit(access, repository, named);
    if (commit === undefined) return [];
    const { path, query } = access.kind.checks(repository, commit);
    return (await this.pageOfList(access, path, query, undefined, readCheck, (check) => JSON.stringify(check))).items;
  }

  /** The branch that changes go into unless another one is named. Undefined when nothing was pushed yet. */
  async mainBranch(workspace: string, repoSlug: string): Promise<string | undefined> {
    const { access, repository } = this.at(workspace, repoSlug);
    return this.mainBranchOf(access, repository);
  }

  private async mainBranchOf(access: Access, repository: string): Promise<string | undefined> {
    try {
      return access.kind.readMainBranch(rowOf(await this.request(access, access.kind.mainBranchAt(repository))));
    } catch (err) {
      if (await this.isMissingIn(access, repository, err, [404])) return undefined;
      throw err;
    }
  }

  /** Undefined when nothing was pushed yet. */
  private async newestCommit(access: Access, repository: string, ref: string | undefined): Promise<string | undefined> {
    const { hasToNameBranch, newestCommit, idOfCommit } = access.kind;
    const branch = ref ?? (hasToNameBranch ? await this.mainBranchOf(access, repository) : undefined);
    if (hasToNameBranch && branch === undefined) return undefined;
    try {
      const page = await this.request(access, `${repository}/commits?${pageQuery(newestCommit(branch), '')}`);
      const commit = rowsOf(rowOf(page))[0]?.[idOfCommit];
      if (typeof commit === 'string' && FULL_COMMIT_RE.test(commit)) return commit;
    } catch (err) {
      if (!(await this.isMissingIn(access, repository, err, [400, 404]))) throw err;
    }
    if (ref !== undefined) throw new BranchNotThereError('Bitbucket', ref);
    return undefined;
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
  return firstChars(`Listing Bitbucket ${what}${workspace && repoSlug ? ` (${workspace}/${repoSlug})` : ''}`, 120);
};

const sayCheck = ({ name, state, description, url }: BitbucketCheck): string =>
  `${name} [${state}]${description ? ` ${description}` : ''}${url ? ` ${url}` : ''}`;

export function createBitbucketForgeModule(
  service = new BitbucketForgeService(),
  options?: BitbucketModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-bitbucket',
      name: 'Bitbucket Forge',
      version: '4.7.1',
      kind: 'forge',
      description: 'Pull requests, checks and issues at bitbucket.org or on a Bitbucket Data Center, and verification of its webhooks',
      capabilities: [
        'bitbucket.prs.list',
        'bitbucket.prs.create',
        'bitbucket.mainBranch.get',
        'bitbucket.checks.get',
        'bitbucket.issues.list',
        'bitbucket.webhooks.verify',
        'bitbucket.configure',
      ],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your Bitbucket account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
        options?.exposure?.record(sid, 'bitbucket', origin);
        options?.taintLedger?.recordRead(sid, 'bitbucket', origin, text);
      };

      ctx.registerRpc({
        method: 'bitbucket.prs.list',
        riskClass: 'network',
        description: 'List Bitbucket repository pull requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: pullRequests, nextCursor } = await service.until(call?.signal).pageOfPullRequests(p.workspace, p.repoSlug, p.state ?? 'OPEN', p.cursor);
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
          workspace: z.string().min(1).max(MAX_NAME_CHARS),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS),
          title: z.string().trim().min(1).max(512),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.mainBranch.get',
        riskClass: 'network',
        description: 'Read which branch of a Bitbucket repository changes go into unless another one is named',
        inputSchema: z.object({ workspace: z.string().min(1).max(MAX_NAME_CHARS), repoSlug: z.string().min(1).max(MAX_NAME_CHARS) }),
        handler: async (p, call) => {
          chats.ofCall();
          return { mainBranch: await service.until(call?.signal).mainBranch(p.workspace, p.repoSlug) };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.checks.get',
        riskClass: 'network',
        description: 'What has checked the newest commit of a branch at Bitbucket, or without ref of the main branch',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS),
          ref: z.string().min(1).max(256).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const checks = await service.until(call?.signal).getChecks(p.workspace, p.repoSlug, p.ref);
          recordRead(sid, `bitbucket:checks:${p.workspace.trim()}/${p.repoSlug.trim()}`, checks.map(sayCheck).join('\n'));
          return { checks };
        },
      });

      ctx.registerRpc({
        method: 'bitbucket.issues.list',
        riskClass: 'network',
        description: 'List Bitbucket repository issues: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: issues, nextCursor } = await service.until(call?.signal).pageOfIssues(p.workspace, p.repoSlug, p.state ?? 'open', p.cursor);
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
          chats.ofCall();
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
          apiBase: z.string().min(1).max(2_048).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_prs',
        isRepeatable: true,
        description: 'List Bitbucket pull requests, 50 at a time: of the project you work in, or of another one with workspace and repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          state: z.enum(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED', 'ALL']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('PRs', i),
        execute: async (i, toolCtx) => {
          const from = chats.ofTool(toolCtx.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const p = i as { workspace?: string; repoSlug?: string; state?: BitbucketPullRequestState; cursor?: string };
          const { workspace, repoSlug } = await nameRepository('bitbucket', p, ['workspace', 'repoSlug'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfPullRequests(workspace, repoSlug, p.state ?? 'OPEN', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          recordRead(from.sessionId, `bitbucket:${workspace.trim()}/${repoSlug.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_checks',
        isRepeatable: true,
        description: 'Show what has checked the newest commit of a branch at Bitbucket, or of the main branch without ref: in the project you work in, or in another one with workspace and repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          ref: z.string().min(1).max(256).optional(),
        }),
        activityLabel: (i) => labelOf('checks', i),
        execute: async (i, toolCtx) => {
          const from = chats.ofTool(toolCtx.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const p = i as { workspace?: string; repoSlug?: string; ref?: string };
          const { workspace, repoSlug } = await nameRepository('bitbucket', p, ['workspace', 'repoSlug'], toolCtx.cwd, options?.findRepository);
          const checks = await service.until(toolCtx.signal).getChecks(workspace, repoSlug, p.ref);
          const output = checks.map((check) => `- ${sayCheck(check)}`).join('\n') || '(no checks)';
          recordRead(from.sessionId, `bitbucket:checks:${workspace.trim()}/${repoSlug.trim()}`, output);
          return { output, detail: `${checks.length} checks` };
        },
      });

      ctx.registerTool?.({
        name: 'bitbucket_issues',
        isRepeatable: true,
        description: 'List Bitbucket issues, 50 at a time: of the project you work in, or of another one with workspace and repoSlug.',
        riskClass: 'network',
        inputSchema: z.object({
          workspace: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          repoSlug: z.string().min(1).max(MAX_NAME_CHARS).optional(),
          state: z.enum(['new', 'open', 'resolved', 'on hold', 'invalid', 'duplicate', 'wontfix', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('issues', i),
        execute: async (i, toolCtx) => {
          const from = chats.ofTool(toolCtx.sessionId);
          if (from.refusal !== undefined) return { output: from.refusal, isError: true };
          const p = i as { workspace?: string; repoSlug?: string; state?: string; cursor?: string };
          const { workspace, repoSlug } = await nameRepository('bitbucket', p, ['workspace', 'repoSlug'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfIssues(workspace, repoSlug, p.state ?? 'open', p.cursor ?? '');
          const issues = page.items;
          const output = (issues.map((x) => `- #${x.id} [${x.state}] ${x.title}`).join('\n') || '(no issues)') + sayMorePages(page);
          recordRead(from.sessionId, `bitbucket:issues:${workspace.trim()}/${repoSlug.trim()}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
