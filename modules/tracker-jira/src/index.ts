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
import { COMMENT, fieldsOf, isEpicName, longText, valueOf, type JiraIssueField, type KnownField, type Lookups, type TextKind } from './issue-fields.ts';
import { issueTypesOf, presetOf, typeCalled, type JiraIssueType, type KnownTypes } from './issue-types.ts';

export type { JiraFieldKind, JiraIssueField } from './issue-fields.ts';
export type { JiraIssueType } from './issue-types.ts';

export interface JiraIssueRecord {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  /** Its page in a browser. */
  readonly url?: string | undefined;
}

/** A step in the workflow of an issue. */
export interface JiraIssueStep {
  /** Its number there. */
  readonly id: string;
  readonly name: string;
  /** The status it leads to. */
  readonly status: string;
  /** What can be filled in on the way, or only what Jira says it needs there and the issue doesn't have yet. */
  readonly fields: readonly JiraIssueField[];
}

interface KnownStep extends JiraIssueStep {
  readonly fields: readonly KnownField[];
}

export interface JiraIssueDetail extends JiraIssueRecord {
  /** In the markup of Jira. */
  readonly description: string;
  /** Where it can go now. */
  readonly steps: readonly JiraIssueStep[];
}

/** What a search finds. */
export interface JiraIssuePage extends ListPage<JiraIssueRecord> {
  /** Why Jira didn't take `jql`, when this is what `jqlIfRefused` finds. It comes with the first page. */
  readonly refusal?: string | undefined;
}

export type JiraFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}-\d+$/;
const TRANSITION_ID_RE = /^[0-9]{1,10}$/;
const MAX_NAME_CHARS = 255;
/** The most entries of a list about a project that Jira gives at once. */
const PAGE_ENTRIES = 200;
/** The same for the boards of a project and their sprints. */
const BOARD_ENTRIES = 50;
/** What the cursor of a page begins with when it belongs to `jqlIfRefused`. */
const IF_REFUSED = 'ifRefused:';
/** The fields of an issue come with everything that can be chosen in them, which can be thousands of versions. */
const MAX_JIRA_RESPONSE_BYTES = 64 * 1024 * 1024;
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

function recordOf(issue: Record<string, unknown>): JiraIssueRecord {
  const fields = isRecord(issue['fields']) ? issue['fields'] : {};
  return {
    id: String(issue['id'] ?? ''),
    key: String(issue['key'] ?? ''),
    summary: String(fields['summary'] ?? ''),
    status: isRecord(fields['status']) ? String(fields['status']['name'] ?? '') : '',
    ...pageOf(issue),
  };
}

/** The same at Atlassian and on a server of one's own. Texts are in the markup of Jira there. */
const pathOfIssue = (key: string): string => `/rest/api/2/issue/${encodeURIComponent(key)}`;

/** Fields that Jira lists by their IDs. */
const rowsByField = (fields: unknown): readonly Record<string, unknown>[] =>
  Object.entries(isRecord(fields) ? fields : {}).map(([fieldId, field]) => ({ ...(isRecord(field) ? field : {}), fieldId }));

/** Whether an issue has something in a field. An empty one is null, an empty list or, as for the time it takes, an object without anything in it. */
const holdsSomething = (value: unknown): boolean =>
  (value !== null && typeof value === 'object' ? Object.keys(value).length > 0 : value !== null && value !== undefined && value !== '');

const shownField = ({ id, name, kind, isRequired, options }: KnownField): JiraIssueField => ({ id, name, kind, isRequired, ...(options ? { options } : {}) });

/** What is filled in of what was entered, if anything is. */
function filledOf(entered: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> | undefined {
  const filled = Object.entries(entered).filter(([, text]) => text.trim() !== '');
  return filled.length > 0 ? Object.fromEntries(filled) : undefined;
}

const NAMED_OPTIONS = 30;
/** A field and what goes into it. */
function fieldText({ name, kind, options = [] }: JiraIssueField): string {
  const named = options.slice(0, NAMED_OPTIONS).map((option) => option.name).join(', ');
  return `"${name}" (${named ? `${kind === 'choices' ? 'some' : 'one'} of ${named}${options.length > NAMED_OPTIONS ? ' and more' : ''}` : kind})`;
}

function wholeIssue({ key, status, summary, url, steps, description }: JiraIssueDetail): string {
  const stepText = ({ name, status: to, fields }: JiraIssueStep): string => {
    const needed = fields.filter(({ isRequired }) => isRequired).map(fieldText).join(' and ');
    return `${to}${name.toLowerCase() === to.toLowerCase() ? '' : ` (${name})`}${needed ? `, which needs ${needed}` : ''}`;
  };
  return [
    `${key} [${status}]: ${summary}`,
    ...(url ? [url] : []),
    `Its status can become: ${steps.map(stepText).join('; ') || 'nothing else now'}`,
    '',
    description || '(no description)',
  ].join('\n');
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
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method !== undefined && !init.onlyReads), secrets));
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
        items: issues.map(recordOf),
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
    return rowsByField(types[0]?.['fields']);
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

  /** What else an issue of one type can hold, with what can be chosen and whether Jira needs it. */
  async listIssueFields(project: string, typeId: string): Promise<{ readonly fields: readonly JiraIssueField[] }> {
    const known = fieldsOf(await this.listForNew(keyOfProject(project), typeId.trim()), await this.isOwnServer());
    return { fields: known.map(shownField) };
  }

  /** Whom Jira knows by this name or email address, as it wants to be told. */
  private async personCalled(asked: string): Promise<Readonly<Record<string, unknown>>> {
    const isOwnServer = await this.isOwnServer();
    const answer = await this.request<unknown>(`/rest/api/${isOwnServer ? '2/user/search?username' : '3/user/search?query'}=${encodeURIComponent(asked)}&maxResults=${PAGE_ENTRIES}`);
    const known = recordsIn(answer).filter((one) => one['accountType'] !== 'app');
    const wanted = asked.toLowerCase();
    const exact = known.filter((one) => ['name', 'displayName', 'emailAddress'].some((name) => String(one[name] ?? '').toLowerCase() === wanted));
    const [person, ...others] = exact.length > 0 ? exact : known;
    if (!person) throw new Error(`Jira knows nobody called "${firstChars(asked, 120)}", or your account may not look for people there.`);
    if (others.length > 0) {
      const names = [person, ...others].slice(0, 5).map((one) => [one['displayName'], one['emailAddress']].filter(Boolean).join(', '));
      throw new Error(`Jira knows several people called "${firstChars(asked, 120)}": ${names.join('; ')}. Enter the full name or the email address of one.`);
    }
    return isOwnServer ? { name: person['name'] } : { accountId: person['accountId'] };
  }

  /** The number of a sprint of the project that runs or is to come. */
  private async sprintCalled(projectKey: string, asked: string): Promise<number> {
    const wanted = asked.toLowerCase();
    const boards = await this.request<unknown>(`/rest/agile/1.0/board?projectKeyOrId=${projectKey}&maxResults=${BOARD_ENTRIES}`);
    const names: string[] = [];
    for (const { id } of recordsIn(isRecord(boards) ? boards['values'] : undefined)) {
      // A board without sprints refuses this.
      const answer = await this.request<unknown>(`/rest/agile/1.0/board/${encodeURIComponent(String(id))}/sprint?state=active,future&maxResults=${BOARD_ENTRIES}`).catch((err: unknown) => {
        if (isRefusal(err, 400)) return undefined;
        throw err;
      });
      for (const sprint of recordsIn(isRecord(answer) ? answer['values'] : undefined)) {
        const name = String(sprint['name'] ?? '').trim();
        if (name.toLowerCase() === wanted && Number.isFinite(sprint['id'])) return Number(sprint['id']);
        names.push(name);
      }
    }
    if (/^\d+$/.test(asked)) return Number(asked);
    throw new Error(`No sprint of this project in Jira that runs or is to come is called "${firstChars(asked, 120)}".${names.length > 0 ? ` There are: ${firstChars([...new Set(names)].join('; '), 1_000)}.` : ''}`);
  }

  /** What was entered for the fields, by their IDs or their names, as Jira takes it. */
  private async valuesOf(entered: Readonly<Record<string, string>>, known: readonly KnownField[], projectKey: string, textKind: TextKind): Promise<Record<string, unknown>> {
    const lookups: Lookups = {
      personCalled: (asked) => this.personCalled(asked),
      sprintCalled: (asked) => this.sprintCalled(projectKey, asked),
    };
    return Object.fromEntries(await Promise.all(Object.entries(entered).map(async ([asked, text]) => {
      const field = known.find(({ id }) => id === asked) ?? known.find(({ name }) => name.toLowerCase() === asked.trim().toLowerCase());
      if (!field) throw new Error(`Jira takes no field "${firstChars(asked, 120)}" here. It takes: ${firstChars(known.map(({ name }) => name).join(', '), 1_000) || 'none'}.`);
      return [field.id, await valueOf(field, text, textKind, lookups)] as const;
    })));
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
    /** What else it holds, as it was entered, by the IDs of the fields. The ID of what was chosen, and several with commas. */
    readonly fields?: Readonly<Record<string, string>> | undefined;
    /** The description and each other long text is in Markdown. */
    readonly isMarkdown?: boolean | undefined;
  }): Promise<JiraIssueRecord> {
    const projectKey = keyOfProject(input.projectKey);
    const summary = input.summary.trim();
    if (!summary) throw new Error('An issue in Jira needs a title.');
    const parentKey = input.parentKey?.trim() ? keyOfIssue(input.parentKey) : undefined;
    const typeId = input.issueTypeId?.trim() || await this.typeOfNew(projectKey, input.issueType?.trim(), parentKey !== undefined);
    const isOwnServer = await this.isOwnServer();
    const textKind: TextKind = { takesMarkup: isOwnServer, isMarkdown: input.isMarkdown === true };
    const entered = filledOf(input.fields);
    const fields: Record<string, unknown> = {
      ...(entered ? await this.valuesOf(entered, fieldsOf(await this.listForNew(projectKey, typeId), isOwnServer), projectKey, textKind) : {}),
      project: { key: projectKey },
      summary,
      issuetype: { id: typeId },
      ...(parentKey ? { parent: { key: parentKey } } : {}),
      ...(input.description === undefined ? {} : { description: longText(input.description, textKind) }),
    };
    const send = (more: Record<string, unknown> = {}): Promise<unknown> => this.request<unknown>(`/rest/api/${isOwnServer ? 2 : 3}/issue`, {
      method: 'POST',
      body: { fields: { ...fields, ...more } },
    });
    const rawCreated = await send().catch(async (err: unknown) => {
      if (!isOwnServer || !isRefusal(err, 400)) throw err;
      const entries = await this.listForNew(projectKey, typeId).catch((): readonly Record<string, unknown>[] => []);
      const epicName = entries.find(isEpicName)?.['fieldId'];
      if (typeof epicName !== 'string' || epicName in fields) throw err;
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

  /** Where the issue can go now. What it has already is not needed once more. */
  private async stepsFrom(issueKey: string): Promise<readonly KnownStep[]> {
    const isOwnServer = await this.isOwnServer();
    const answer = await this.request<unknown>(`${pathOfIssue(issueKey)}/transitions?expand=transitions.fields`);
    const steps = recordsIn(isRecord(answer) ? answer['transitions'] : undefined).map((step) => {
      const name = String(step['name'] ?? '').trim();
      const status = isRecord(step['to']) ? String(step['to']['name'] ?? '').trim() : '';
      return { id: String(step['id'] ?? ''), name: name || status, status: status || name, fields: fieldsOf(rowsByField(step['fields']), isOwnServer, true) };
    });
    const needed = new Set(steps.flatMap(({ fields }) => fields.filter(({ id, isRequired }) => isRequired && id !== COMMENT).map(({ id }) => id)));
    if (needed.size === 0) return steps;
    const issue = await this.request<unknown>(`${pathOfIssue(issueKey)}?fields=${[...needed].map(encodeURIComponent).join(',')}`);
    const has = isRecord(issue) && isRecord(issue['fields']) ? issue['fields'] : {};
    return steps.map((step) => ({
      ...step,
      fields: step.fields.map((field) => (needed.has(field.id) && holdsSomething(has[field.id]) ? { ...field, isRequired: false } : field)),
    }));
  }

  /** One issue with its text and where it can go now, with all that can be filled in on the way or only what is needed. */
  async readIssue(key: string, withAllFields = false): Promise<JiraIssueDetail> {
    const issueKey = keyOfIssue(key);
    const [answer, steps] = await Promise.all([
      this.request<unknown>(`${pathOfIssue(issueKey)}?fields=summary,status,description`),
      this.stepsFrom(issueKey),
    ]);
    const issue = isRecord(answer) ? answer : {};
    return {
      ...recordOf(issue),
      description: isRecord(issue['fields']) ? String(issue['fields']['description'] ?? '') : '',
      steps: steps.map(({ fields, ...step }) => ({ ...step, fields: fields.filter(({ isRequired }) => withAllFields || isRequired).map(shownField) })),
    };
  }

  /** `description` takes the place of the whole old one, in the markup of Jira, so that what Markdown doesn't know stays in it. */
  async updateIssue(input: { readonly issueKey: string; readonly summary?: string | undefined; readonly description?: string | undefined }): Promise<void> {
    const { issueKey, summary, description } = input;
    await this.request(pathOfIssue(keyOfIssue(issueKey)), {
      method: 'PUT',
      body: { fields: { ...(summary === undefined ? {} : { summary: summary.trim() }), ...(description === undefined ? {} : { description }) } },
      mayBeEmpty: true,
    });
  }

  /** `transitionId` is the number of a step in the issue's workflow, and `to` the name of it or of the status it leads to. */
  async transitionIssue(input: {
    readonly issueKey: string;
    readonly transitionId?: string | undefined;
    readonly to?: string | undefined;
    /** What is filled in on the way, by the IDs or the names of the fields. Long texts are in the markup of Jira. */
    readonly fields?: Readonly<Record<string, string>> | undefined;
  }): Promise<{ readonly transitioned: boolean; readonly issueKey: string; readonly status?: string | undefined }> {
    const issueKey = keyOfIssue(input.issueKey);
    const asked = input.transitionId?.trim();
    if (asked !== undefined && !TRANSITION_ID_RE.test(asked)) throw new Error(cantBe(asked, 'number of a step', 'Jira'));
    const entered = filledOf(input.fields);
    const move = async (id: string, { [COMMENT]: comment, ...fields }: Record<string, unknown> = {}): Promise<void> => {
      await this.request(`${pathOfIssue(issueKey)}/transitions`, {
        method: 'POST',
        body: {
          transition: { id },
          ...(Object.keys(fields).length > 0 ? { fields } : {}),
          ...(comment === undefined ? {} : { update: { [COMMENT]: [{ add: { body: comment } }] } }),
        },
        mayBeEmpty: true,
      });
    };
    if (asked !== undefined && !entered) {
      await move(asked);
      return { transitioned: true, issueKey };
    }
    const steps = await this.stepsFrom(issueKey);
    const wanted = (input.to ?? '').trim();
    const isWanted = (name: string): boolean => name.toLowerCase() === wanted.toLowerCase();
    const step = asked === undefined
      ? steps.find(({ status }) => isWanted(status)) ?? steps.find(({ name }) => isWanted(name))
      : steps.find(({ id }) => id === asked);
    if (!step) {
      const there = [...new Set(steps.map(({ status }) => status))].join(', ');
      throw new Error(`This issue can't go to "${firstChars(asked ?? wanted, 120)}" at Jira now. It can go to: ${there || 'nothing'}.`);
    }
    const values: Record<string, unknown> = entered ? await this.valuesOf(entered, step.fields, issueKey.replace(/-\d+$/, ''), { takesMarkup: true, isMarkdown: false }) : {};
    const missing = step.fields.filter(({ id, isRequired }) => isRequired && values[id] === undefined);
    if (missing.length > 0) throw new Error(`To go to "${step.status}", this issue also needs these fields at Jira: ${missing.map(fieldText).join('; ')}.`);
    await move(step.id, values);
    return { transitioned: true, issueKey, status: step.status };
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
      version: '4.7.2',
      kind: 'tool-pack',
      description: 'Search, create, and transition Jira issues via Jira REST API v3',
      capabilities: ['jira.issues.search', 'jira.issues.get', 'jira.issueTypes.list', 'jira.issueFields.list', 'jira.issues.create', 'jira.issues.transition'],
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
        method: 'jira.issues.get',
        riskClass: 'network',
        description: 'Read one Jira issue by its key, with its description in the markup of Jira and the steps it can go now: what they are called, the status each leads to, and what Jira says it needs to be filled in for it, or with withAllFields all that can be',
        inputSchema: z.object({
          issueKey: z.string().trim().min(1).max(32),
          withAllFields: z.boolean().optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const issue = await service.until(call?.signal).readIssue(p.issueKey, p.withAllFields);
          recordRead(sid, `jira:${issue.key}`, wholeIssue(issue));
          return issue;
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
        method: 'jira.issueFields.list',
        riskClass: 'network',
        description: 'List what else a new Jira issue of one type can hold, such as a component or a priority, with what can be chosen there and whether Jira needs it',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1).max(MAX_NAME_CHARS),
          issueTypeId: z.string().trim().min(1).max(32),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const known = await service.until(call?.signal).listIssueFields(p.projectKey, p.issueTypeId);
          recordRead(sid, `jira:fields of ${firstChars(p.projectKey, 80)}`, known.fields.flatMap(({ name, options = [] }) => [name, ...options.map((option) => option.name)]).join('\n'));
          return known;
        },
      });
      ctx.registerRpc({
        method: 'jira.issues.create',
        riskClass: 'network',
        description: 'Create a Jira issue of a type its project has: issueTypeId, or its name as issueType, otherwise the preset one. A subtask needs the key of the issue it belongs to as parentKey. What else it holds is in fields, by the IDs that jira.issueFields.list gives: the ID or the name of an option, several with commas between them. With isMarkdown, the description and the long ones of fields are read as Markdown',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1).max(MAX_NAME_CHARS),
          // Jira says itself when it is too long
          summary: z.string().trim().min(1).max(65_536),
          description: z.string().max(65_536).optional(),
          isMarkdown: z.boolean().optional(),
          issueTypeId: z.string().trim().min(1).max(32).optional(),
          issueType: z.string().max(MAX_NAME_CHARS).optional(),
          parentKey: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
          fields: z.record(z.string().min(1).max(MAX_NAME_CHARS), z.string().max(65_536)).optional(),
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
        description: 'Transition a Jira issue to a new workflow state: transitionId, or the name of the step or the status as to. What Jira needs on the way is in fields, by the IDs or the names of the fields, with the ID or the name of an option',
        inputSchema: z.object({
          issueKey: z.string().trim().min(1).max(32),
          transitionId: z.string().trim().min(1).max(10).optional(),
          to: z.string().trim().min(1).max(255).optional(),
          fields: z.record(z.string().min(1).max(MAX_NAME_CHARS), z.string().max(65_536)).optional(),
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
        description: 'Search Jira issues using a JQL query, maxResults (default 20) at a time. With issue instead of jql, that one whole: its description, in the markup of Jira, and what its status can become.',
        riskClass: 'network',
        inputSchema: z.object({
          jql: z.string().min(1).max(4_096).optional(),
          issue: z.string().trim().min(1).max(32).optional().describe('Its key, such as ENG-12'),
          maxResults: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: () => 'Searching Jira issues',
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const { jql, issue: key, maxResults = 20, cursor } = i as { jql?: string; issue?: string; maxResults?: number; cursor?: string };
          if (key) {
            const issue = await service.until(toolCtx.signal).readIssue(key);
            const output = wholeIssue(issue);
            recordRead(chat.sessionId, `jira:${issue.key}`, output);
            return { output, detail: issue.key };
          }
          if (jql === undefined) return { output: 'Name what to search for with jql, or one issue with issue.', isError: true };
          const page = await service.until(toolCtx.signal).pageOfIssues({ jql, maxResults, cursor });
          const issues = page.items;
          const output = (issues.map((x) => `- ${x.key} [${x.status}]: ${x.summary}`).join('\n') || '(no issues)') + sayMorePages(page);
          recordRead(chat.sessionId, `jira:${firstChars(jql.trim(), 80)}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
      ctx.registerTool?.({
        name: 'jira_issue_change',
        description: 'Change the title, the description or the status of an issue at Jira. A description takes the place of the whole old one, so read that first: jira_issues with issue.',
        riskClass: 'network',
        inputSchema: z.object({
          issue: z.string().trim().min(1).max(32).describe('Its key, such as ENG-12'),
          title: z.string().trim().min(1).max(65_536).optional(),
          description: z.string().max(65_536).optional().describe('In the markup of Jira as jira_issues shows it, not in Markdown: h2. Title, *bold*, {{code}}, [text|https://example.com]'),
          status: z.string().trim().min(1).max(MAX_NAME_CHARS).optional().describe('The name of it or of the step to it, such as Done'),
          fields: z.record(z.string().min(1).max(MAX_NAME_CHARS), z.string().max(65_536)).optional().describe('What Jira needs for the new status, by the names of the fields, such as Resolution'),
        }),
        activityLabel: (i) => `Changing ${(i as { issue: string }).issue} at Jira`,
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const { issue: issueKey, title: summary, description, status: to, fields } = i as {
            issue: string; title?: string; description?: string; status?: string; fields?: Record<string, string>;
          };
          const texts = [...(summary === undefined ? [] : ['title']), ...(description === undefined ? [] : ['description'])].join(' and the ');
          if (!texts && to === undefined) {
            return { output: 'Say what to change: the title, the description or the status. What is in fields goes with a status.', isError: true };
          }
          const jira = service.until(toolCtx.signal);
          if (texts) await jira.updateIssue({ issueKey, summary, description });
          const key = issueKey.toUpperCase();
          if (to === undefined) return { output: `Changed the ${texts} of ${key} at Jira.`, detail: key };
          const moved = await jira.transitionIssue({ issueKey, to, fields }).catch((err: unknown) => {
            if (!texts) throw err;
            throw new Error(`The ${texts} of ${key} changed at Jira, but its status did not. ${err instanceof Error ? err.message : String(err)}`);
          });
          return { output: `${key} is now in "${moved.status ?? to}" at Jira.${texts ? ` The ${texts} changed too.` : ''}`, detail: key };
        },
      });
    },
  });
}
