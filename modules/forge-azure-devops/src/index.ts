import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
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
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface AzureDevOpsPullRequest {
  readonly pullRequestId: number;
  readonly title: string;
  readonly status: string;
  readonly url: string;
  readonly sourceRefName: string;
  readonly targetRefName: string;
  readonly createdBy: string;
}

export interface AzureDevOpsWorkItem {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly workItemType: string;
  readonly url: string;
}

export interface AzureDevOpsSecretStorePort {
  get?(key: string): string | undefined;
  set(key: string, value: string, scope?: 'daemon-needed' | 'surface-local'): void;
}

type AzureDevOpsPullRequestStatus = 'active' | 'abandoned' | 'completed' | 'all';

export type AzureDevOpsFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const AZDO_SEGMENT_RE = /^[A-Za-z0-9._ -]{1,128}$/;
const AZDO_PR_STATUSES: ReadonlySet<string> = new Set(['active', 'abandoned', 'completed', 'all']);
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_AZDO_RESPONSE_BYTES = 2 * 1024 * 1024;
const AZDO_PRS_PER_PAGE = 100;
/** So many work items are listed by their latest change, the others by their number. */
const AZDO_LATEST_CHANGES = 1_000;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function assertSegment(raw: string, label: string): string {
  const s = raw.trim();
  if (!AZDO_SEGMENT_RE.test(s) || s === '.' || s === '..' || s.includes('..')) {
    throw new Error(cantBe(raw, label, 'Azure DevOps'));
  }
  return encodeURIComponent(s);
}

function normalizeGitRef(branch: string): string {
  const clean = branch.trim();
  if (!clean || /[\r\n\0]/.test(clean) || clean.includes('..')) {
    throw new Error(cantBe(branch, 'branch', 'Azure DevOps'));
  }
  return clean.startsWith('refs/') ? clean : `refs/heads/${clean}`;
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

function validateAzureDevOpsBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(hasLineBreak('AZURE_DEVOPS_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error(cantBeRead('AZURE_DEVOPS_API_BASE'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Azure DevOps API base');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(notEncrypted('AZURE_DEVOPS_PAT', host));
    }
  }
  return safe;
}

/**
 * Constant-time Azure DevOps webhook verification supporting BOTH:
 * - HMAC-SHA256 (`sha256=<64-hex>` header over `rawBody`)
 * - Shared-secret header (`timingSafeEqual` on SHA-256 digests so secret length never leaks).
 */
export function verifyAzureDevOpsWebhook(input: {
  readonly secret: string;
  readonly rawBody?: string | undefined;
  readonly signatureHeader?: string | undefined;
  readonly sharedSecretHeader?: string | undefined;
}): boolean {
  const cleanSecret = input.secret.trim();
  if (!cleanSecret) return false;

  if (input.signatureHeader !== undefined && input.signatureHeader.trim() !== '') {
    if (typeof input.rawBody !== 'string') return false;
    const cleanHeader = input.signatureHeader.trim();
    if (!cleanHeader.toLowerCase().startsWith('sha256=')) return false;
    const providedHex = cleanHeader.slice('sha256='.length).trim();
    if (!HEX_64_RE.test(providedHex)) return false;
    const expectedHex = createHmac('sha256', cleanSecret)
      .update(input.rawBody, 'utf8')
      .digest('hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const providedBuf = Buffer.from(providedHex, 'hex');
    if (expectedBuf.length !== providedBuf.length) return false;
    return timingSafeEqual(expectedBuf, providedBuf);
  }

  if (input.sharedSecretHeader !== undefined && input.sharedSecretHeader.trim() !== '') {
    const expectedDigest = createHash('sha256').update(cleanSecret, 'utf8').digest();
    const providedDigest = createHash('sha256').update(input.sharedSecretHeader.trim(), 'utf8').digest();
    return timingSafeEqual(expectedDigest, providedDigest);
  }

  return false;
}

export interface AzureDevOpsForgeServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly secretStore?: AzureDevOpsSecretStorePort | undefined;
  readonly apiBase?: string | undefined;
}

export class AzureDevOpsForgeService {
  private configuredApiBase?: string | undefined;

  constructor(
    private readonly fetchImpl: AzureDevOpsFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: AzureDevOpsForgeServiceOptions,
  ) {
    if (options?.apiBase) {
      this.configuredApiBase = validateAzureDevOpsBaseUrl(options.apiBase);
    }
  }

  configure(input: {
    readonly pat?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredPat: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    let configuredPat = false;
    let configuredWebhookSecret = false;
    if (input.pat !== undefined) {
      const cleanPat = assertResolvedToken(input.pat, 'AZURE_DEVOPS_PAT');
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_PAT');
      secrets.set('AZURE_DEVOPS_PAT', cleanPat, 'daemon-needed');
      configuredPat = true;
    }
    if (input.webhookSecret !== undefined) {
      const cleanSecret = assertResolvedToken(input.webhookSecret, 'AZURE_DEVOPS_WEBHOOK_SECRET');
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_WEBHOOK_SECRET');
      secrets.set('AZURE_DEVOPS_WEBHOOK_SECRET', cleanSecret, 'daemon-needed');
      configuredWebhookSecret = true;
    }
    if (input.apiBase !== undefined) {
      const cleanApiBase = validateAzureDevOpsBaseUrl(input.apiBase);
      if (!secrets) throw new Error('Vault secretStore is required to persist AZURE_DEVOPS_API_BASE');
      secrets.set('AZURE_DEVOPS_API_BASE', cleanApiBase, 'daemon-needed');
      this.configuredApiBase = cleanApiBase;
    }
    return {
      configuredPat,
      configuredWebhookSecret,
      ...(this.configuredApiBase ? { apiBase: this.configuredApiBase } : {}),
    };
  }

  private resolveSecret(key: 'AZURE_DEVOPS_PAT' | 'AZURE_DEVOPS_WEBHOOK_SECRET'): {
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
    const safeBase = validateAzureDevOpsBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Azure DevOps API base', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** `readPage` picks what is needed out of a page of a list, or out of an answer that is shown with a link to `webBase`. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
    readPage?: (json: unknown, webBase: string) => T,
  ): Promise<T> {
    const { value: pat, fromVault: patFromVault } = this.resolveSecret('AZURE_DEVOPS_PAT');
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('AZURE_DEVOPS_API_BASE'));
    const rawVaultBase = this.options?.vaultSecretResolver
      ? this.options.vaultSecretResolver('AZURE_DEVOPS_API_BASE')
      : this.options?.secretStore?.get?.('AZURE_DEVOPS_API_BASE');
    if (rawVaultBase !== undefined && /[\r\n\0]/.test(rawVaultBase)) {
      throw new Error(hasLineBreak('AZURE_DEVOPS_API_BASE'));
    }
    const vaultBase = rawVaultBase?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error(cantBeRead('AZURE_DEVOPS_API_BASE'));
    }
    const rawEnvBase = this.env['AZURE_DEVOPS_API_BASE'];
    const envBase = rawEnvBase?.trim();
    const effectiveConfiguredBase = this.configuredApiBase ?? (vaultBase ? rawVaultBase : undefined);
    if (patFromVault && !effectiveConfiguredBase && envBase) {
      throw new Error(addressNotSaved('AZURE_DEVOPS_PAT', 'AZURE_DEVOPS_API_BASE'));
    }
    if (!patFromVault && !effectiveConfiguredBase && rawEnvBase !== undefined && /[\r\n\0]/.test(rawEnvBase)) {
      throw new Error(hasLineBreak('AZURE_DEVOPS_API_BASE'));
    }
    const selectedRawBase = effectiveConfiguredBase ?? (patFromVault ? undefined : rawEnvBase);
    const rawBase = selectedRawBase?.trim() ? selectedRawBase : 'https://dev.azure.com';
    const basicAuth = Buffer.from(`:${pat}`, 'utf8').toString('base64');
    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(notEncrypted('AZURE_DEVOPS_PAT', dest.url.hostname));
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `Basic ${basicAuth}`,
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
        throw new Error(serviceMoved('Azure DevOps', resp.status));
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new ServiceRefusedError('Azure DevOps', resp.status);
      }
      const json = await readBoundedJsonStrict(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_AZDO_RESPONSE_BYTES, 'Azure DevOps response');
      return readPage ? readPage(json, baseUrl) : json as T;
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [pat, basicAuth]));
    }
  }

  verifyWebhook(input: {
    readonly rawBody?: string | undefined;
    readonly signatureHeader?: string | undefined;
    readonly sharedSecretHeader?: string | undefined;
  }): boolean {
    const { value: secret } = this.resolveSecret('AZURE_DEVOPS_WEBHOOK_SECRET');
    return verifyAzureDevOpsWebhook({ ...input, secret });
  }

  async listPullRequests(
    organization: string,
    project: string,
    repository: string,
    status: AzureDevOpsPullRequestStatus = 'active',
  ): Promise<AzureDevOpsPullRequest[]> {
    return [...(await this.pageOfPullRequests(organization, project, repository, status)).items];
  }

  /** One page of the pull requests, or without a cursor all of them. */
  async pageOfPullRequests(
    organization: string,
    project: string,
    repository: string,
    status: AzureDevOpsPullRequestStatus = 'active',
    cursor?: string,
  ): Promise<ListPage<AzureDevOpsPullRequest>> {
    const org = assertSegment(organization, 'organization');
    const proj = assertSegment(project, 'project');
    const repo = assertSegment(repository, 'repository');
    if (typeof status !== 'string' || !AZDO_PR_STATUSES.has(status)) {
      throw new Error(`Invalid Azure DevOps PR status: "${String(status)}"`);
    }
    const path = `/${org}/${proj}/_apis/git/repositories/${repo}/pullrequests?searchCriteria.status=${encodeURIComponent(status)}&$top=${AZDO_PRS_PER_PAGE}&api-version=7.1`;
    return readListPage(cursor, (page) => {
      if (!/^\d{0,9}$/.test(page)) throw new Error('Invalid cursor for the pull requests of Azure DevOps');
      const skip = Number(page);
      return this.request(skip === 0 ? path : `${path}&$skip=${skip}`, {}, (data, webBase) => {
        const values = isRecord(data) && Array.isArray(data['value']) ? data['value'].filter(isRecord) : [];
        const items = values.map((r) => {
          const createdBy = isRecord(r['createdBy']) ? r['createdBy'] : {};
          const pullRequestId = Number(r['pullRequestId'] ?? 0);
          return {
            pullRequestId,
            title: String(r['title'] ?? ''),
            status: String(r['status'] ?? ''),
            // The address in the answer is that of the API.
            url: `${webBase}/${org}/${proj}/_git/${repo}/pullrequest/${pullRequestId}`,
            sourceRefName: String(r['sourceRefName'] ?? ''),
            targetRefName: String(r['targetRefName'] ?? ''),
            createdBy: String(createdBy['displayName'] ?? createdBy['uniqueName'] ?? ''),
          };
        });
        // Azure DevOps names no next page: there is one as long as the pages are full.
        return { items, nextCursor: values.length >= AZDO_PRS_PER_PAGE ? String(skip + AZDO_PRS_PER_PAGE) : undefined };
      });
    }, (pr) => pr.pullRequestId);
  }

  async createPullRequest(input: {
    readonly organization: string;
    readonly project: string;
    readonly repository: string;
    readonly title: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly description?: string | undefined;
  }): Promise<AzureDevOpsPullRequest> {
    const org = assertSegment(input.organization, 'organization');
    const proj = assertSegment(input.project, 'project');
    const repo = assertSegment(input.repository, 'repository');
    const sourceRefName = normalizeGitRef(input.sourceBranch);
    const targetRefName = normalizeGitRef(input.targetBranch);
    return this.request(
      `/${org}/${proj}/_apis/git/repositories/${repo}/pullrequests?api-version=7.1`,
      {
        method: 'POST',
        body: {
          title: input.title,
          sourceRefName,
          targetRefName,
          ...(input.description !== undefined ? { description: input.description } : {}),
        },
      },
      (raw, webBase) => {
        const r = isRecord(raw) ? raw : {};
        const createdBy = isRecord(r['createdBy']) ? r['createdBy'] : {};
        const pullRequestId = Number(r['pullRequestId'] ?? 0);
        return {
          pullRequestId,
          title: String(r['title'] ?? input.title),
          status: String(r['status'] ?? 'active'),
          url: `${webBase}/${org}/${proj}/_git/${repo}/pullrequest/${pullRequestId}`,
          sourceRefName: String(r['sourceRefName'] ?? sourceRefName),
          targetRefName: String(r['targetRefName'] ?? targetRefName),
          createdBy: String(createdBy['displayName'] ?? createdBy['uniqueName'] ?? ''),
        };
      },
    );
  }

  /** One page of the work items, `top` of them. Without `top` and a cursor, all of them. */
  async pageOfWorkItems(
    organization: string,
    project: string,
    options?: { readonly top?: number | undefined; readonly state?: string | undefined; readonly cursor?: string | undefined },
  ): Promise<ListPage<AzureDevOpsWorkItem>> {
    const org = assertSegment(organization, 'organization');
    const proj = assertSegment(project, 'project');
    const top = Math.max(1, Math.min(200, Math.floor(options?.top ?? 200)));
    const safeState = options?.state?.trim();
    if (safeState && !/^[A-Za-z0-9 _-]{1,64}$/.test(safeState)) {
      throw new Error(`Invalid Azure DevOps work item state: "${safeState}"`);
    }
    const from = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project${safeState ? ` AND [System.State] = '${safeState}'` : ''}`;
    return readListPage(options?.cursor ?? (options?.top === undefined ? undefined : ''), async (cursor) => {
      // A query has no pages and ends at 20,000 items. The latest changes come first, by counting them again on each
      // page; what is older comes from the highest number down, each page from the last number on.
      const [, order, at] = /^(changed|below):(\d{1,10})$/.exec(cursor || 'changed:0') ?? [];
      const byChange = order === 'changed';
      const start = Number(at);
      if (at === undefined || (byChange && start >= AZDO_LATEST_CHANGES)) throw new Error('Invalid cursor for the work items of Azure DevOps');
      const queryRes = await this.request<unknown>(
        `/${org}/${proj}/_apis/wit/wiql?$top=${byChange ? start + top : top}&api-version=7.1`,
        { method: 'POST', body: { query: byChange ? `${from} ORDER BY [System.ChangedDate] DESC` : `${from} AND [System.Id] < ${start} ORDER BY [System.Id] DESC` } },
      );
      const ids = (isRecord(queryRes) && Array.isArray(queryRes['workItems']) ? queryRes['workItems'].filter(isRecord) : [])
        .map((r) => Number(r['id'] ?? 0))
        .filter((id) => Number.isInteger(id) && id > 0)
        .slice(byChange ? start : 0)
        .slice(0, top);
      if (ids.length === 0) return { items: [] };

      const items = await this.request(
        `/${org}/${proj}/_apis/wit/workitems?ids=${ids.join(',')}&fields=System.Title,System.State,System.WorkItemType&errorPolicy=omit&api-version=7.1`,
        {},
        (data, webBase) => (isRecord(data) && Array.isArray(data['value']) ? data['value'].filter(isRecord) : []).map((item) => {
          const fields = isRecord(item['fields']) ? item['fields'] : {};
          const id = Number(item['id'] ?? 0);
          return {
            id,
            title: String(fields['System.Title'] ?? ''),
            state: String(fields['System.State'] ?? ''),
            workItemType: String(fields['System.WorkItemType'] ?? ''),
            url: `${webBase}/${org}/${proj}/_workitems/edit/${id}`,
          };
        }),
      );
      const next = !byChange ? `below:${Math.min(...ids)}` : start + top < AZDO_LATEST_CHANGES ? `changed:${start + top}` : `below:${2 ** 31 - 1}`;
      return { items, nextCursor: ids.length === top ? next : undefined };
    }, (item) => item.id);
  }
}

export interface AzureDevOpsModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly findRepository?: RepositoryFinder | undefined;
}

/** What the call of a tool says it works on, when the project is named. */
const labelOf = (what: string, input: unknown): string => {
  const { organization, project } = input as { readonly organization?: string; readonly project?: string };
  return `Listing Azure DevOps ${what}${organization && project ? ` (${organization}/${project})` : ''}`.slice(0, 120);
};

export function createAzureDevOpsForgeModule(
  service = new AzureDevOpsForgeService(),
  options?: AzureDevOpsModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-azure-devops',
      name: 'Azure DevOps Forge',
      version: '4.4.0',
      kind: 'forge',
      description: 'Azure DevOps pull requests, work items, and webhook signature verification via REST API 7.1',
      capabilities: [
        'azdo.prs.list',
        'azdo.prs.create',
        'azdo.workItems.list',
        'azdo.webhooks.verify',
        'azdo.configure',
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Azure DevOps credentials.`,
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
        options?.exposure?.record(sid, 'azure-devops', origin);
        options?.taintLedger?.recordRead(sid, 'azure-devops', origin, text);
      };

      ctx.registerRpc({
        method: 'azdo.prs.list',
        riskClass: 'network',
        description: 'List Azure DevOps Git pull requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          repository: z.string().min(1).max(128),
          status: z.enum(['active', 'abandoned', 'completed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.prs.list', p.sessionId);
          const { items: pullRequests, nextCursor } = await service.pageOfPullRequests(p.organization, p.project, p.repository, p.status ?? 'active', p.cursor);
          if (pullRequests.length > 0) {
            const summary = pullRequests
              .map((pr) => `#${pr.pullRequestId} [${pr.status}] ${pr.title} (${pr.sourceRefName}->${pr.targetRefName})`)
              .join('\n');
            recordRead(sid, `azdo:${p.organization.trim()}/${p.project.trim()}/${p.repository.trim()}`, summary);
          }
          return { pullRequests, nextCursor };
        },
      });

      ctx.registerRpc({
        method: 'azdo.prs.create',
        riskClass: 'network',
        description: 'Create an Azure DevOps Git pull request',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          repository: z.string().min(1).max(128),
          title: z.string().trim().min(1).max(512),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('azdo.prs.create', p.sessionId);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'azdo.workItems.list',
        riskClass: 'network',
        description: 'Query Azure DevOps work items via WIQL: all of them, or top at a time with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          top: z.number().int().min(1).max(200).optional(),
          state: z.string().min(1).max(64).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('azdo.workItems.list', p.sessionId);
          const { items: workItems, nextCursor } = await service.pageOfWorkItems(p.organization, p.project, p);
          if (workItems.length > 0) {
            const summary = workItems
              .map((w) => `#${w.id} [${w.workItemType}/${w.state}] ${w.title}`)
              .join('\n');
            recordRead(sid, `azdo:wit:${p.organization.trim()}/${p.project.trim()}`, summary);
          }
          return { workItems, nextCursor };
        },
      });

      ctx.registerRpc({
        method: 'azdo.webhooks.verify',
        riskClass: 'admin',
        description: 'Verify Azure DevOps webhook HMAC-SHA256 signature or shared-secret header',
        inputSchema: z.object({
          rawBody: z.string().optional(),
          signatureHeader: z.string().optional(),
          sharedSecretHeader: z.string().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('azdo.webhooks.verify');
          return { valid: service.verifyWebhook(p) };
        },
      });

      ctx.registerRpc({
        method: 'azdo.configure',
        riskClass: 'admin',
        description: 'Persist Azure DevOps PAT and webhook secret to encrypted vault and optional custom API base',
        inputSchema: z.object({
          pat: z.string().min(1).max(4_096).optional(),
          webhookSecret: z.string().min(1).max(4_096).optional(),
          apiBase: z.string().url().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('azdo.configure', p.sessionId);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'azdo_prs',
        description: 'List Azure DevOps pull requests, 100 at a time: of the repository you work in, or of another one with organization, project and repository.',
        riskClass: 'network',
        inputSchema: z.object({
          organization: z.string().min(1).max(128).optional(),
          project: z.string().min(1).max(128).optional(),
          repository: z.string().min(1).max(128).optional(),
          status: z.enum(['active', 'abandoned', 'completed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('PRs', i),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused azdo_prs: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused azdo_prs: non-owner / peer-exposed session cannot access owner Azure DevOps credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused azdo_prs: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { organization?: string; project?: string; repository?: string; status?: AzureDevOpsPullRequestStatus; cursor?: string };
          const { organization, project, repository } = await nameRepository('azure-devops', p, ['organization', 'project', 'repository'], toolCtx.cwd, options?.findRepository);
          const page = await service.pageOfPullRequests(organization, project, repository, p.status ?? 'active', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.pullRequestId} [${x.status}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          if (effectiveSessionId) recordRead(effectiveSessionId, `azdo:${organization.trim()}/${project.trim()}/${repository.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'azdo_work_items',
        description: 'List Azure DevOps work items, the latest changes first, top (default 50) at a time: of the project you work in, or of another one with organization and project.',
        riskClass: 'network',
        inputSchema: z.object({
          organization: z.string().min(1).max(128).optional(),
          project: z.string().min(1).max(128).optional(),
          top: z.number().int().min(1).max(200).optional(),
          state: z.string().min(1).max(64).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('work items', i),
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused azdo_work_items: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused azdo_work_items: non-owner / peer-exposed session cannot access owner Azure DevOps credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused azdo_work_items: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { organization?: string; project?: string; top?: number; state?: string; cursor?: string };
          const { organization, project } = await nameRepository('azure-devops', p, ['organization', 'project'], toolCtx.cwd, options?.findRepository);
          const page = await service.pageOfWorkItems(organization, project, { ...p, top: p.top ?? 50 });
          const items = page.items;
          const output = (items.map((w) => `- #${w.id} [${w.workItemType}/${w.state}] ${w.title}`).join('\n') || '(no work items)') + sayMorePages(page);
          if (effectiveSessionId) recordRead(effectiveSessionId, `azdo:wit:${organization.trim()}/${project.trim()}`, output);
          return { output, detail: `${items.length} work items` };
        },
      });
    },
  });
}
