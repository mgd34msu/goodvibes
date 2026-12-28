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
  type ListPage,
  notEncrypted,
  readEntered,
  readListPage,
  RefusedError,
  sayMorePages,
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
  readBoundedJsonStrict,
  readNeededJson,
  requestFromService,
  resolveSafeServiceDestination,
  serviceRefusal,
  whyServiceFailed,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { issueTypesOf, presetOf, typeCalled, type JiraIssueType, type KnownTypes } from './issue-types.ts';

export type { JiraIssueType } from './issue-types.ts';

export interface JiraIssueRecord {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  /** Its page in a browser. */
  readonly url?: string | undefined;
}

/** What a search finds. */
export interface JiraIssuePage extends ListPage<JiraIssueRecord> {
  /** Why Jira didn't take `jql`, when this is what `jqlIfRefused` finds. It comes with the first page. */
  readonly refusal?: string | undefined;
}

export type JiraFetchLike =(input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}-\d+$/;
const TRANSITION_ID_RE = /^[0-9]{1,10}$/;
const MAX_NAME_CHARS = 255;
/** The most entries of a list about a project that Jira gives at once. */
const PAGE_ENTRIES = 200;
/** What the cursor of a page begins with when it belongs to `jqlIfRefused`. */
const IF_REFUSED = 'ifRefused:';
/** What Jira calls the field for the short name of an epic. On a server of one's own there is no epic without it. */
const EPIC_NAME = 'com.pyxis.greenhopper.jira:gh-epic-label';
const MAX_JIRA_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const recordsIn = (list: unknown): readonly Record<string, unknown>[] => (Array.isArray(list) ? list.filter(isRecord) : []);

const isRefusal = (err: unknown, status: number): err is ServiceRefusedError => err instanceof ServiceRefusedError && err.status === status;

function keyOfProject(typed: string): string {
  const key = typed.trim().toUpperCase();
  if (!PROJECT_KEY_RE.test(key)) throw new Error(cantBe(typed, 'key of a project', 'Jira'));
  return key;
}

function keyOfIssue(typed: string): string {
  const key = typed.trim().toUpperCase();
  if (!ISSUE_KEY_RE.test(key)) throw new Error(cantBe(typed, 'key of an issue', 'Jira'));
  return key;
}

/** Jira names each issue by the address for programs, which begins as the one of its page in a browser. */
function pageOf({ self, key }: Record<string, unknown>): Pick<JiraIssueRecord, 'url'> {
  const site = typeof self === 'string' ? /^(https?:\/\/[^?#\s]+)\/rest\/api\//.exec(self)?.[1] : undefined;
  // Tokens for a part of Jira go through an address for all sites, where no page is.
  if (site === undefined || site.startsWith('https://api.atlassian.com/') || !ISSUE_KEY_RE.test(String(key))) return {};
  return { url: `${site}/browse/${String(key)}` };
}

function validateJiraBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('JIRA_BASE_URL'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('JIRA_BASE_URL'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Jira');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('JIRA_API_TOKEN', host));
    }
  }
  return safe;
}

export interface JiraTrackerServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly stop?: AbortSignal | undefined;
}

export class JiraTrackerService {
  /** By the address that was entered. */
  private readonly ownServers = new Map<string, boolean>();

  constructor(
    private readonly fetchImpl: JiraFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: JiraTrackerServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. Both remember the same servers. */
  until(stop: AbortSignal | undefined): JiraTrackerService {
    return stop ? Object.create(this, { options: { value: { ...this.options, stop } } }) : this;
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateJiraBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'the address of Jira', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        signal: this.options?.stop,
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** Where Jira is, and what lets GoodVibes in there. */
  private access(): { readonly address: string; readonly authHeader: string; readonly secrets: readonly string[] } {
    const entered = {
      env: this.env,
      saved: this.options?.vaultSecretResolver,
      isSaved: this.options?.hasVaultKey,
      outsideKey: this.options?.outsideKey,
    };
    const { token, isSaved, address } = signInFor('JIRA_API_TOKEN', entered);
    // The one in the environment belongs to the token there.
    const { value: account } = readEntered('JIRA_EMAIL', isSaved ? { ...entered, env: {} } : entered);
    const email = account?.trim() ? usableKey(account, 'JIRA_EMAIL', entered.outsideKey) : undefined;
    if (email && email.includes(':')) {
      throw new Error('The email address for Jira can\'t have a colon in it.');
    }
    const basicEncoded = email ? Buffer.from(`${email}:${token}`).toString('base64') : undefined;
    const authHeader = basicEncoded ? `Basic ${basicEncoded}` : `Bearer ${token}`;
    return { address, authHeader, secrets: basicEncoded ? [token, basicEncoded] : [token] };
  }

  /** A Jira on a server of one's own takes other calls than the one at Atlassian, which may have an address of its own too. */
  private async isOwnServer(): Promise<boolean> {
    const { address } = this.access();
    const { hostname } = new URL(validateJiraBaseUrl(address));
    if (hostname.endsWith('.atlassian.net') || hostname === 'api.atlassian.com') return false;
    const known = this.ownServers.get(address);
    if (known !== undefined) return known;
    const info = await this.request<unknown>('/rest/api/2/serverInfo');
    const isOwn = !isRecord(info) || info['deploymentType'] !== 'Cloud';
    this.ownServers.set(address, isOwn);
    return isOwn;
  }

  private async request<T>(path: string, init?: {
    readonly method?: string; readonly body?: unknown; readonly onlyReads?: boolean; readonly mayBeEmpty?: boolean;
  }): Promise<T> {
    const { address, authHeader, secrets } = this.access();
    try {
      const dest = await this.resolveDestination(address);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('JIRA_API_TOKEN', dest.url.hostname));
        }
      }
      const baseUrl = `${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        authorization: authHeader,
        'content-type': 'application/json',
        accept: 'application/json',
      };
      const resp = await requestFromService('Jira', targetUrl, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Jira', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('Jira', resp, (said) => redactKnownValues(said, secrets));
      if (resp.status === 204) {
        await resp.body?.cancel().catch(() => {});
        return {} as T;
      }
      const read = init?.mayBeEmpty ? readBoundedJsonStrict : readNeededJson;
      return await read(resp, MAX_JIRA_RESPONSE_BYTES, 'Jira') as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method === 'POST' && !init.onlyReads), secrets));
    }
  }

  async searchIssues(input: { readonly jql: string; readonly maxResults?: number | undefined }): Promise<JiraIssueRecord[]> {
    return [...(await this.pageOfIssues(input)).items];
  }

  /**
   * One page of what the search finds, `maxResults` of it. Without that and a cursor, all of it. When Jira doesn't take
   * `jql`, it is what `jqlIfRefused` finds.
   */
  async pageOfIssues(input: {
    readonly jql: string;
    readonly jqlIfRefused?: string | undefined;
    readonly maxResults?: number | undefined;
    readonly cursor?: string | undefined;
  }): Promise<JiraIssuePage> {
    const { jqlIfRefused } = input;
    let refusal: string | undefined;
    const maxResults = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.maxResults) ? input.maxResults! : 100)));
    const isOwnServer = await this.isOwnServer();
    const readPage = async (jql: string, cursor: string): Promise<ListPage<JiraIssueRecord>> => {
      if (isOwnServer && !/^\d{0,9}$/.test(cursor)) throw new Error('Invalid cursor for the issues of Jira');
      const startAt = Number(cursor);
      const data = await this.request<unknown>(isOwnServer ? '/rest/api/2/search' : '/rest/api/3/search/jql', {
        method: 'POST',
        onlyReads: true,
        body: {
          jql: jql.trim(), maxResults, fields: ['summary', 'status'], ...(isOwnServer ? { startAt } : cursor ? { nextPageToken: cursor } : {}),
        },
      });
      const answer = isRecord(data) ? data : {};
      const issues = Array.isArray(answer['issues']) ? answer['issues'].filter(isRecord) : [];
      const next = startAt + issues.length;
      return {
        items: issues.map((issue) => {
          const fields = isRecord(issue['fields']) ? issue['fields'] : {};
          const status = isRecord(fields['status']) ? fields['status'] : {};
          return {
            id: String(issue['id'] ?? ''),
            key: String(issue['key'] ?? ''),
            summary: String(fields['summary'] ?? ''),
            status: String(status['name'] ?? ''),
            ...pageOf(issue),
          };
        }),
        nextCursor: isOwnServer
          ? (issues.length > 0 && next < Number(answer['total']) ? String(next) : undefined)
          : answer['isLast'] !== true && typeof answer['nextPageToken'] === 'string' ? answer['nextPageToken'] : undefined,
      };
    };
    const page = await readListPage(input.cursor ?? (input.maxResults === undefined ? undefined : ''), async (cursor) => {
      if (jqlIfRefused === undefined) return readPage(input.jql, cursor);
      if (!cursor.startsWith(IF_REFUSED)) {
        try {
          return await readPage(input.jql, cursor);
        } catch (err) {
          if (cursor !== '' || !isRefusal(err, 400)) throw err;
          refusal = err.said ?? err.message;
        }
      }
      const inPlace = await readPage(jqlIfRefused, cursor.slice(IF_REFUSED.length));
      return inPlace.nextCursor === undefined ? inPlace : { ...inPlace, nextCursor: `${IF_REFUSED}${inPlace.nextCursor}` };
    }, (issue) => issue.id);
    return refusal === undefined ? page : { ...page, refusal };
  }

  /** The types a new issue of a project can have, or the fields of an issue of one type. */
  private async listForNew(projectKey: string, typeId?: string): Promise<readonly Record<string, unknown>[]> {
    const isOwnServer = await this.isOwnServer();
    const path = `/rest/api/${isOwnServer ? 2 : 3}/issue/createmeta`;
    const type = typeId === undefined ? undefined : encodeURIComponent(typeId);
    try {
      const { items } = await readListPage(undefined, async (cursor) => {
        const startAt = Number(cursor);
        const answer = await this.request<unknown>(`${path}/${projectKey}/issuetypes${type ? `/${type}` : ''}?startAt=${startAt}&maxResults=${PAGE_ENTRIES}`);
        const page = isRecord(answer) ? answer : {};
        const entries = recordsIn(page['values'] ?? page['issueTypes'] ?? page['fields']);
        const next = startAt + entries.length;
        return { items: entries, nextCursor: entries.length > 0 && next < Number(page['total']) ? String(next) : undefined };
      }, (entry) => String(entry['id'] ?? entry['fieldId']));
      return items;
    } catch (err) {
      if (!isOwnServer || !isRefusal(err, 404)) throw err;
    }
    // A server before version 8.4 answers it only like this.
    const answer = await this.request<unknown>(`${path}?projectKeys=${projectKey}${type ? `&issuetypeIds=${type}&expand=projects.issuetypes.fields` : ''}`);
    const types = recordsIn(recordsIn(isRecord(answer) ? answer['projects'] : undefined)[0]?.['issuetypes']);
    if (!type) return types;
    const fields = types[0]?.['fields'];
    return Object.entries(isRecord(fields) ? fields : {}).map(([fieldId, field]) => ({ ...(isRecord(field) ? field : {}), fieldId }));
  }

  private async knownTypes(projectKey: string): Promise<KnownTypes> {
    const rows = await this.listForNew(projectKey).catch((err: unknown) => {
      if (isRefusal(err, 404)) return [];
      throw err;
    });
    return issueTypesOf(rows, projectKey);
  }

  /** What a new issue of a project can be, in the order of Jira. `preset` is the ID of the one it becomes when none is chosen. */
  async listIssueTypes(project: string): Promise<{ readonly issueTypes: readonly JiraIssueType[]; readonly preset: string }> {
    const types = await this.knownTypes(keyOfProject(project));
    return { issueTypes: types.map(({ id, name, isSubtask }) => ({ id, name, isSubtask })), preset: presetOf(types).id };
  }

  /** The ID of the type that is called like this, or of the preset one. */
  private async typeOfNew(projectKey: string, asked: string | undefined, hasParent: boolean): Promise<string> {
    const types = await this.knownTypes(projectKey);
    const { id, name, isSubtask } = asked ? typeCalled(types, asked, projectKey) : presetOf(types);
    if (isSubtask && !hasParent) throw new Error(`In Jira, an issue of the type "${name}" belongs to another one. Name that one too.`);
    return id;
  }

  async createIssue(input: {
    readonly projectKey: string;
    readonly summary: string;
    readonly description?: string | undefined;
    /** The ID of its type, or the name of it in `issueType`. Without both, the preset one. */
    readonly issueTypeId?: string | undefined;
    readonly issueType?: string | undefined;
    /** The issue it belongs to. */
    readonly parentKey?: string | undefined;
  }): Promise<JiraIssueRecord> {
    const projectKey = keyOfProject(input.projectKey);
    const summary = input.summary.trim();
    if (!summary) throw new Error('An issue in Jira needs a title.');
    const parentKey = input.parentKey?.trim() ? keyOfIssue(input.parentKey) : undefined;
    const typeId = input.issueTypeId?.trim() || await this.typeOfNew(projectKey, input.issueType?.trim(), parentKey !== undefined);
    const fields: Record<string, unknown> = {
      project: { key: projectKey },
      summary,
      issuetype: { id: typeId },
      ...(parentKey ? { parent: { key: parentKey } } : {}),
    };
    const isOwnServer = await this.isOwnServer();
    if (input.description !== undefined) {
      fields['description'] = isOwnServer ? input.description : {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: input.description }] }],
      };
    }
    const send = (more: Record<string, unknown> = {}): Promise<unknown> => this.request<unknown>(`/rest/api/${isOwnServer ? 2 : 3}/issue`, {
      method: 'POST',
      body: { fields: { ...fields, ...more } },
    });
    const rawCreated = await send().catch(async (err: unknown) => {
      if (!isOwnServer || !isRefusal(err, 400)) throw err;
      const entries = await this.listForNew(projectKey, typeId).catch((): readonly Record<string, unknown>[] => []);
      const epicName = entries.find(({ schema }) => isRecord(schema) && schema['custom'] === EPIC_NAME)?.['fieldId'];
      if (typeof epicName !== 'string') throw err;
      return send({ [epicName]: summary });
    });
    const created = isRecord(rawCreated) ? rawCreated : {};
    return {
      id: String(created['id'] ?? ''),
      key: String(created['key'] ?? ''),
      summary,
      status: 'Open',
      ...pageOf(created),
    };
  }

  /** The number of the step that is called like this or leads to a status called like this. */
  private async transitionTo(path: string, asked: string): Promise<string> {
    const answer = await this.request<unknown>(path);
    const steps = (isRecord(answer) && Array.isArray(answer['transitions']) ? answer['transitions'].filter(isRecord) : []).map((step) => ({
      id: String(step['id'] ?? ''),
      names: [step['name'], isRecord(step['to']) ? step['to']['name'] : undefined].map((name) => String(name ?? '').trim()),
    }));
    const wanted = asked.trim().toLowerCase();
    const step = steps.find(({ names }) => names.some((name) => name.toLowerCase() === wanted));
    if (step) return step.id;
    const there = [...new Set(steps.map(({ names: [name, status] }) => status || name))].join(', ');
    throw new Error(`This issue can't go to "${firstChars(asked.trim(), 120)}" at Jira now. It can go to: ${there || 'nothing'}.`);
  }

  /** `transitionId` is the number of a step in the issue's workflow, and `to` the name of it or of the status it leads to. */
  async transitionIssue(input: { readonly issueKey: string; readonly transitionId?: string | undefined; readonly to?: string | undefined }): Promise<{ readonly transitioned: boolean; readonly issueKey: string }> {
    const issueKey = keyOfIssue(input.issueKey);
    const path = `/rest/api/${await this.isOwnServer() ? 2 : 3}/issue/${encodeURIComponent(issueKey)}/transitions`;
    const transitionId = input.transitionId?.trim() ?? await this.transitionTo(path, input.to ?? '');
    if (!TRANSITION_ID_RE.test(transitionId)) throw new Error(cantBe(transitionId, 'number of a step', 'Jira'));
    await this.request(path, {
      method: 'POST',
      body: { transition: { id: transitionId } },
      mayBeEmpty: true,
    });
    return { transitioned: true, issueKey };
  }
}

export interface JiraTrackerModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export function createJiraTrackerModule(
  service = new JiraTrackerService(),
  options?: JiraTrackerModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'tracker-jira',
      name: 'Jira Issue Tracker',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'Search, create, and transition Jira issues via Jira REST API v3',
      capabilities: ['jira.issues.search', 'jira.issueTypes.list', 'jira.issues.create', 'jira.issues.transition'],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your Jira account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
        options?.exposure?.record(sid, 'jira', origin);
        options?.taintLedger?.recordRead(sid, 'jira', origin, text);
      };
      ctx.registerRpc({
        method: 'jira.issues.search',
        riskClass: 'network',
        description: 'Search Jira issues with JQL: all that match, or maxResults at a time with cursor (empty for the first page, then nextCursor). When Jira refuses jql, jqlIfRefused is searched, and refusal says why Jira did',
        inputSchema: z.object({
          jql: z.string().trim().min(1).max(65_536),
          jqlIfRefused: z.string().trim().min(1).max(65_536).optional(),
          maxResults: z.number().int().min(1).max(100).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: issues, nextCursor, refusal } = await service.until(call?.signal).pageOfIssues(p);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `${iss.key} [${iss.status}] ${iss.summary}`)
              .join('\n');
            recordRead(sid, `jira:${firstChars(p.jql.trim(), 80)}`, summary);
          }
          return { issues, nextCursor, refusal };
        },
      });
      ctx.registerRpc({
        method: 'jira.issueTypes.list',
        riskClass: 'network',
        description: 'List what a new issue of a Jira project can be, such as a task or a bug, with the ID of the type that is preset',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1).max(MAX_NAME_CHARS),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const types = await service.until(call?.signal).listIssueTypes(p.projectKey);
          recordRead(sid, `jira:types of ${firstChars(p.projectKey, 80)}`, types.issueTypes.map(({ name }) => name).join('\n'));
          return types;
        },
      });
      ctx.registerRpc({
        method: 'jira.issues.create',
        riskClass: 'network',
        description: 'Create a Jira issue of a type its project has: issueTypeId, or its name as issueType, otherwise the preset one. A subtask needs the key of the issue it belongs to as parentKey',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1).max(MAX_NAME_CHARS),
          // Jira says itself when it is too long
          summary: z.string().trim().min(1).max(65_536),
          description: z.string().max(65_536).optional(),
          issueTypeId: z.string().trim().min(1).max(32).optional(),
          issueType: z.string().max(MAX_NAME_CHARS).optional(),
          parentKey: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerRpc({
        method: 'jira.issues.transition',
        riskClass: 'network',
        description: 'Transition a Jira issue to a new workflow state: transitionId, or the name of the step or the status as to',
        inputSchema: z.object({
          issueKey: z.string().trim().min(1).max(32),
          transitionId: z.string().trim().min(1).max(10).optional(),
          to: z.string().trim().min(1).max(255).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).refine(({ transitionId, to }) => (transitionId ?? to) !== undefined, 'Name the status the issue goes to.'),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.transitionIssue(p);
        },
      });
      ctx.registerTool?.({
        name: 'jira_issues',
        isRepeatable: true,
        description: 'Search Jira issues using a JQL query, maxResults (default 20) at a time.',
        riskClass: 'network',
        inputSchema: z.object({
          jql: z.string().min(1).max(4_096),
          maxResults: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: () => 'Searching Jira issues',
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { jql: string; maxResults?: number; cursor?: string };
          const page = await service.until(toolCtx.signal).pageOfIssues({ ...p, maxResults: p.maxResults ?? 20 });
          const issues = page.items;
          const output = (issues.map((x) => `- ${x.key} [${x.status}]: ${x.summary}`).join('\n') || '(no issues)') + sayMorePages(page);
          recordRead(chat.sessionId, `jira:${firstChars(p.jql.trim(), 80)}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
