import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  cantBe,
  cantBeRead,
  chatsOf,
  defineModule,
  type EnteredKeys,
  firstChars,
  type GoodVibesModule,
  hasLineBreak,
  hasToLookLike,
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
  readNeededJson,
  requestFromService,
  resolveSafeServiceDestination,
  serviceRefusal,
  whyServiceFailed,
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

/** What a new work item of a project can be, such as a bug or a task, by name. */
export interface AzureDevOpsWorkItemTypes {
  readonly types: readonly string[];
  /** What it is when none is chosen. */
  readonly preset: string;
}

export interface AzureDevOpsSecretStorePort {
  get?(key: string): string | undefined;
  setAll(changes: SecretChanges): void;
}

type AzureDevOpsPullRequestStatus = 'active' | 'abandoned' | 'completed' | 'all';

export type AzureDevOpsFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** In no name of an organization, project or repository: these end a part of an address, or can't be written in one. */
const IS_IN_NO_NAME = /[/\\\p{Cc}\p{Surrogate}]/u;
/** As long as a text field of a work item can be. */
const MAX_STATE_CHARS = 255;
const AZDO_PR_STATUSES: ReadonlySet<string> = new Set(['active', 'abandoned', 'completed', 'all']);
const HEX_64_RE = /^[0-9a-f]{64}$/i;
const MAX_AZDO_RESPONSE_BYTES = 2 * 1024 * 1024;
const AZDO_PRS_PER_PAGE = 100;
/** So many work items are listed by their latest change, the others by their number. */
const AZDO_LATEST_CHANGES = 1_000;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

/** The type a project plans its work with: a user story, a backlog item, a requirement or an issue, depending on its process. */
const USUAL_TYPE = 'Microsoft.RequirementCategory';
/** What GoodVibes is not for: test plans, requests for a review from Visual Studio and the like. */
const HIDDEN_TYPES = 'Microsoft.HiddenCategory';
/** Where the form of a bug has its text. It doesn't show the other field. */
const TEXT_OF_BUG = 'Microsoft.VSTS.TCM.ReproSteps';
const TEXT_OF_OTHERS = 'System.Description';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const rowsOf = (list: unknown): Record<string, unknown>[] => (Array.isArray(list) ? list.filter(isRecord) : []);
const valuesOf = (answer: unknown): Record<string, unknown>[] => rowsOf(isRecord(answer) ? answer['value'] : undefined);
const nameOf = (type: unknown): string => (isRecord(type) ? String(type['name'] ?? '') : '');

const asHtml = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replace(/\r?\n/g, '<br>');

/** `project` is the address of the project in a browser. */
function workItemOf(item: Record<string, unknown>, project: string): AzureDevOpsWorkItem {
  const fields = isRecord(item['fields']) ? item['fields'] : {};
  const id = Number(item['id'] ?? 0);
  return {
    id,
    title: String(fields['System.Title'] ?? ''),
    state: String(fields['System.State'] ?? ''),
    workItemType: String(fields['System.WorkItemType'] ?? ''),
    url: `${project}/_workitems/edit/${id}`,
  };
}

/** A name as a part of an address. Only what would lead to another place is refused: Azure DevOps says itself which names it has. */
function assertSegment(raw: string, label: string): string {
  const s = raw.trim();
  if (!s || s === '.' || s === '..' || IS_IN_NO_NAME.test(s)) {
    throw new Error(cantBe(raw, label, 'Azure DevOps'));
  }
  return encodeURIComponent(s);
}

/** A text in a query, which ends at a single quote. Two of them are one in the text. */
const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

function normalizeGitRef(branch: string): string {
  const clean = branch.trim();
  if (!clean || /[\r\n\0]/.test(clean) || clean.includes('..')) {
    throw new Error(cantBe(branch, 'branch', 'Azure DevOps'));
  }
  return clean.startsWith('refs/') ? clean : `refs/heads/${clean}`;
}

/**
 * With a token it doesn't accept, Azure DevOps mostly doesn't refuse: it sends its page for signing in, with 203, or
 * leads on to it. A 203 with data comes from a proxy on the way and is an answer like any other.
 */
function asksToSignIn({ status, headers }: Response): boolean {
  if (status === 203) return !/\bjson\b/i.test(headers.get('content-type') ?? '');
  const leadsTo = status >= 300 && status < 400 ? headers.get('location') : null;
  return leadsTo !== null && /^[^?#]*\/_signin\/?(?:[?#]|$)/i.test(leadsTo);
}

function validateAzureDevOpsBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('AZURE_DEVOPS_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('AZURE_DEVOPS_API_BASE'));
  }
  if (!URL.canParse(raw.trim())) throw new SignInNeededError(hasToLookLike('AZURE_DEVOPS_API_BASE'));
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Azure DevOps');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('AZURE_DEVOPS_PAT', host));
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
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly secretStore?: AzureDevOpsSecretStorePort | undefined;
  readonly stop?: AbortSignal | undefined;
}

export class AzureDevOpsForgeService {
  constructor(
    private readonly fetchImpl: AzureDevOpsFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: AzureDevOpsForgeServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. */
  until(stop: AbortSignal | undefined): AzureDevOpsForgeService {
    return stop ? new AzureDevOpsForgeService(this.fetchImpl, this.env, { ...this.options, stop }) : this;
  }

  configure(input: {
    readonly pat?: string | undefined;
    readonly webhookSecret?: string | undefined;
    readonly apiBase?: string | undefined;
  }): { readonly configuredPat: boolean; readonly configuredWebhookSecret: boolean; readonly apiBase?: string | undefined } {
    const secrets = this.options?.secretStore;
    if (!secrets) throw new Error(KEEPS_NO_KEYS);
    const pat = input.pat === undefined ? undefined : usableKey(input.pat, 'AZURE_DEVOPS_PAT');
    const webhookSecret = input.webhookSecret === undefined ? undefined : usableKey(input.webhookSecret, 'AZURE_DEVOPS_WEBHOOK_SECRET');
    const apiBase = input.apiBase === undefined ? undefined : validateAzureDevOpsBaseUrl(input.apiBase);
    secrets.setAll({ AZURE_DEVOPS_PAT: pat, AZURE_DEVOPS_WEBHOOK_SECRET: webhookSecret, AZURE_DEVOPS_API_BASE: apiBase });
    return {
      configuredPat: pat !== undefined,
      configuredWebhookSecret: webhookSecret !== undefined,
      ...(apiBase !== undefined ? { apiBase } : {}),
    };
  }

  private get entered(): EnteredKeys {
    const { vaultSecretResolver, hasVaultKey, outsideKey, secretStore } = this.options ?? {};
    return { env: this.env, saved: vaultSecretResolver ?? ((key) => secretStore?.get?.(key)), isSaved: hasVaultKey, outsideKey };
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateAzureDevOpsBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'the address of Azure DevOps', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        signal: this.options?.stop,
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** `readPage` picks what is needed out of a page of a list, or out of an answer that is shown with a link to `webBase`. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown; readonly contentType?: string; readonly onlyReads?: boolean },
    readPage?: (json: unknown, webBase: string) => T,
  ): Promise<T> {
    const { token: pat, address } = signInFor('AZURE_DEVOPS_PAT', this.entered);
    const basicAuth = Buffer.from(`:${pat}`, 'utf8').toString('base64');
    try {
      const dest = await this.resolveDestination(address);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('AZURE_DEVOPS_PAT', dest.url.hostname));
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: `Basic ${basicAuth}`,
        'content-type': init?.contentType ?? 'application/json',
        accept: 'application/json',
      };
      const resp = await requestFromService('Azure DevOps', targetUrl, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (asksToSignIn(resp)) {
        await resp.body?.cancel().catch(() => {});
        throw new SignInNeededError('Azure DevOps does not accept the token. Enter a new one.');
      }
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Azure DevOps', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('Azure DevOps', resp, (said) => redactKnownValues(said, [pat, basicAuth]));
      const json = await readNeededJson(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_AZDO_RESPONSE_BYTES, 'Azure DevOps');
      return readPage ? readPage(json, baseUrl) : json as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method === 'POST' && !init.onlyReads), [pat, basicAuth]));
    }
  }

  verifyWebhook(input: {
    readonly rawBody?: string | undefined;
    readonly signatureHeader?: string | undefined;
    readonly sharedSecretHeader?: string | undefined;
  }): boolean {
    const { value } = readEntered('AZURE_DEVOPS_WEBHOOK_SECRET', this.entered);
    return verifyAzureDevOpsWebhook({ ...input, secret: usableKey(value, 'AZURE_DEVOPS_WEBHOOK_SECRET', this.options?.outsideKey) });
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

  /** The branch that changes go into unless another one is named. Undefined when nothing was pushed yet. */
  async mainBranch(organization: string, project: string, repository: string): Promise<string | undefined> {
    const at = `/${assertSegment(organization, 'organization')}/${assertSegment(project, 'project')}/_apis/git/repositories/${assertSegment(repository, 'repository')}`;
    const found = await this.request<unknown>(`${at}?api-version=7.1`);
    return isRecord(found) && typeof found['defaultBranch'] === 'string' ? found['defaultBranch'].replace(/^refs\/heads\//, '') : undefined;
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
    const state = options?.state?.trim();
    const from = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project${state ? ` AND [System.State] = ${quoted(state)}` : ''}`;
    return readListPage(options?.cursor ?? (options?.top === undefined ? undefined : ''), async (cursor) => {
      // A query has no pages and ends at 20,000 items. The latest changes come first, by counting them again on each
      // page; what is older comes from the highest number down, each page from the last number on.
      const [, order, at] = /^(changed|below):(\d{1,10})$/.exec(cursor || 'changed:0') ?? [];
      const byChange = order === 'changed';
      const start = Number(at);
      if (at === undefined || (byChange && start >= AZDO_LATEST_CHANGES)) throw new Error('Invalid cursor for the work items of Azure DevOps');
      const queryRes = await this.request<unknown>(
        `/${org}/${proj}/_apis/wit/wiql?$top=${byChange ? start + top : top}&api-version=7.1`,
        { method: 'POST', onlyReads: true, body: { query: byChange ? `${from} ORDER BY [System.ChangedDate] DESC` : `${from} AND [System.Id] < ${start} ORDER BY [System.Id] DESC` } },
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
        (data, webBase) => valuesOf(data).map((item) => workItemOf(item, `${webBase}/${org}/${proj}`)),
      );
      const next = !byChange ? `below:${Math.min(...ids)}` : start + top < AZDO_LATEST_CHANGES ? `changed:${start + top}` : `below:${2 ** 31 - 1}`;
      return { items, nextCursor: ids.length === top ? next : undefined };
    }, (item) => item.id);
  }

  async workItemTypes(organization: string, project: string): Promise<AzureDevOpsWorkItemTypes> {
    const at = `/${assertSegment(organization, 'organization')}/${assertSegment(project, 'project')}/_apis/wit`;
    const read = <T>(what: string, pick: (rows: Record<string, unknown>[]) => T): Promise<T> =>
      this.request(`${at}/${what}?api-version=7.1`, {}, (data) => pick(valuesOf(data)));
    const [names, categories] = await Promise.all([
      read('workitemtypes', (types) => types.filter((type) => type['isDisabled'] !== true).map(nameOf)),
      read('workitemtypecategories', (rows) => new Map(rows.map((row) => [row['referenceName'], row]))),
    ]);
    const hidden = new Set(rowsOf(categories.get(HIDDEN_TYPES)?.['workItemTypes']).map(nameOf));
    const types = names.filter((name) => !hidden.has(name));
    const usual = nameOf(categories.get(USUAL_TYPE)?.['defaultWorkItemType']);
    return { types, preset: types.includes(usual) ? usual : types[0] ?? '' };
  }

  /** `type` is the name of one that the project has. Without it, the item is what the project plans its work with. */
  async createWorkItem(input: {
    readonly organization: string;
    readonly project: string;
    readonly title: string;
    readonly type?: string | undefined;
    /** In Markdown. */
    readonly description?: string | undefined;
  }): Promise<AzureDevOpsWorkItem> {
    const place = `/${assertSegment(input.organization, 'organization')}/${assertSegment(input.project, 'project')}`;
    const type = input.type?.trim() || (await this.workItemTypes(input.organization, input.project)).preset;
    const path = `${place}/_apis/wit/workitemtypes/${assertSegment(type, 'type of a work item')}?api-version=7.1`;
    const textField = await this.request(path, {}, (known) => (
      rowsOf(isRecord(known) ? known['fields'] : undefined).some((field) => field['referenceName'] === TEXT_OF_BUG) ? TEXT_OF_BUG : TEXT_OF_OTHERS
    )).catch(async (err: unknown) => {
      if (!(err instanceof ServiceRefusedError) || err.status !== 404) throw err;
      const { types } = await this.workItemTypes(input.organization, input.project);
      throw new Error(`"${firstChars(type, 120)}" is no type of a work item in this project at Azure DevOps. It has: ${types.join(', ')}.`);
    });
    const text = input.description?.trim() ? input.description : undefined;
    const send = (more: ReadonlyArray<readonly [path: string, value: string]>): Promise<AzureDevOpsWorkItem> => this.request(
      `${place}/_apis/wit/workitems/$${assertSegment(type, 'type of a work item')}?api-version=7.1`,
      {
        method: 'POST',
        contentType: 'application/json-patch+json',
        body: [['fields/System.Title', input.title] as const, ...more].map(([at, value]) => ({ op: 'add', path: `/${at}`, value })),
      },
      (made, webBase) => workItemOf(isRecord(made) ? made : {}, `${webBase}${place}`),
    );
    if (text === undefined) return send([]);
    return send([[`fields/${textField}`, text], [`multilineFieldsFormat/${textField}`, 'Markdown']]).catch((err: unknown) => {
      // A server of one's own may not know Markdown there yet.
      if (!(err instanceof ServiceRefusedError) || err.status !== 400) throw err;
      return send([[`fields/${textField}`, asHtml(text)]]);
    });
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
  return firstChars(`Listing Azure DevOps ${what}${organization && project ? ` (${organization}/${project})` : ''}`, 120);
};

export function createAzureDevOpsForgeModule(
  service = new AzureDevOpsForgeService(),
  options?: AzureDevOpsModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-azure-devops',
      name: 'Azure DevOps Forge',
      version: '4.7.1',
      kind: 'forge',
      description: 'Azure DevOps pull requests, work items, and webhook signature verification via REST API 7.1',
      capabilities: [
        'azdo.prs.list',
        'azdo.prs.create',
        'azdo.mainBranch.get',
        'azdo.workItems.list',
        'azdo.workItems.create',
        'azdo.workItemTypes.list',
        'azdo.webhooks.verify',
        'azdo.configure',
      ],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your Azure DevOps account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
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
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: pullRequests, nextCursor } = await service.until(call?.signal).pageOfPullRequests(p.organization, p.project, p.repository, p.status ?? 'active', p.cursor);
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
          chats.ofCall(p.sessionId);
          return service.createPullRequest(p);
        },
      });

      ctx.registerRpc({
        method: 'azdo.mainBranch.get',
        riskClass: 'network',
        description: 'Read which branch of an Azure DevOps repository changes go into unless another one is named',
        inputSchema: z.object({ organization: z.string().min(1).max(128), project: z.string().min(1).max(128), repository: z.string().min(1).max(128) }),
        handler: async (p, call) => {
          chats.ofCall();
          return { mainBranch: await service.until(call?.signal).mainBranch(p.organization, p.project, p.repository) };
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
          state: z.string().min(1).max(MAX_STATE_CHARS).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: workItems, nextCursor } = await service.until(call?.signal).pageOfWorkItems(p.organization, p.project, p);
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
        method: 'azdo.workItemTypes.list',
        riskClass: 'network',
        description: 'List what a new work item of an Azure DevOps project can be, such as a bug or a task, with the type that is preset',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const known = await service.until(call?.signal).workItemTypes(p.organization, p.project);
          recordRead(sid, `azdo:types:${p.organization.trim()}/${p.project.trim()}`, known.types.join('\n'));
          return known;
        },
      });

      ctx.registerRpc({
        method: 'azdo.workItems.create',
        riskClass: 'network',
        description: 'Create a work item in an Azure DevOps project, of a type it has, otherwise of the preset one. The description is Markdown',
        inputSchema: z.object({
          organization: z.string().min(1).max(128),
          project: z.string().min(1).max(128),
          title: z.string().trim().min(1).max(512),
          type: z.string().trim().min(1).max(128).optional(),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createWorkItem(p);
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
          chats.ofCall();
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
          apiBase: z.string().min(1).max(2_048).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.configure(p);
        },
      });

      ctx.registerTool?.({
        name: 'azdo_prs',
        isRepeatable: true,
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
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { organization?: string; project?: string; repository?: string; status?: AzureDevOpsPullRequestStatus; cursor?: string };
          const { organization, project, repository } = await nameRepository('azure-devops', p, ['organization', 'project', 'repository'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfPullRequests(organization, project, repository, p.status ?? 'active', p.cursor ?? '');
          const prs = page.items;
          const output = (prs.map((x) => `- #${x.pullRequestId} [${x.status}] ${x.title}`).join('\n') || '(no PRs)') + sayMorePages(page);
          recordRead(chat.sessionId, `azdo:${organization.trim()}/${project.trim()}/${repository.trim()}`, output);
          return { output, detail: `${prs.length} PRs` };
        },
      });

      ctx.registerTool?.({
        name: 'azdo_work_items',
        isRepeatable: true,
        description: 'List Azure DevOps work items, the latest changes first, top (default 50) at a time: of the project you work in, or of another one with organization and project.',
        riskClass: 'network',
        inputSchema: z.object({
          organization: z.string().min(1).max(128).optional(),
          project: z.string().min(1).max(128).optional(),
          top: z.number().int().min(1).max(200).optional(),
          state: z.string().min(1).max(MAX_STATE_CHARS).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => labelOf('work items', i),
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { organization?: string; project?: string; top?: number; state?: string; cursor?: string };
          const { organization, project } = await nameRepository('azure-devops', p, ['organization', 'project'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfWorkItems(organization, project, { ...p, top: p.top ?? 50 });
          const items = page.items;
          const output = (items.map((w) => `- #${w.id} [${w.workItemType}/${w.state}] ${w.title}`).join('\n') || '(no work items)') + sayMorePages(page);
          recordRead(chat.sessionId, `azdo:wit:${organization.trim()}/${project.trim()}`, output);
          return { output, detail: `${items.length} work items` };
        },
      });
    },
  });
}
