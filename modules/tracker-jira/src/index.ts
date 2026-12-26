import { z } from 'zod';
import {
  addressNotSaved,
  cantBe,
  cantBeRead,
  defineModule,
  type GoodVibesModule,
  hasLineBreak,
  type ListPage,
  notEncrypted,
  notEntered,
  readListPage,
  RefusedError,
  sayMorePages,
  serviceMoved,
  SignInNeededError,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  serviceRefusal,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface JiraIssueRecord {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  /** Its page in a browser. */
  readonly url?: string | undefined;
}

export type JiraFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROJECT_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}$/;
const ISSUE_KEY_RE = /^[A-Z][A-Z0-9_]{0,19}-\d+$/;
const TRANSITION_ID_RE = /^[0-9]{1,10}$/;
const MAX_JIRA_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function assertResolvedCredential(raw: string | undefined, envKey: string): string {
  if (raw !== undefined && /[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak(envKey));
  }
  const val = raw?.trim();
  if (!val) throw new SignInNeededError(notEntered(envKey));
  if (UNRESOLVED_TOKEN_REF_RE.test(val)) {
    throw new SignInNeededError(cantBeRead(envKey));
  }
  return val;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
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
  const safe = assertSafeServiceBaseUrl(raw, 'Jira base URL');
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
}

export class JiraTrackerService {
  /** By the address that was entered. */
  private readonly ownServers = new Map<string, Promise<boolean>>();

  constructor(
    private readonly fetchImpl: JiraFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: JiraTrackerServiceOptions,
  ) {}

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateJiraBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'Jira base URL', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  /** Where Jira is, and what lets GoodVibes in there. */
  private access(): { readonly rawBase: string; readonly authHeader: string; readonly secrets: readonly string[] } {
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('JIRA_BASE_URL'));
    const vaultHasToken = Boolean(this.options?.hasVaultKey?.('JIRA_API_TOKEN'));
    const rawBaseVault = this.options?.vaultSecretResolver?.('JIRA_BASE_URL');
    const rawBaseEnv = this.env['JIRA_BASE_URL'];
    const rawTokenVault = this.options?.vaultSecretResolver?.('JIRA_API_TOKEN');
    const rawTokenEnv = this.env['JIRA_API_TOKEN'];
    if (rawBaseVault !== undefined && /[\r\n\0]/.test(rawBaseVault)) {
      throw new SignInNeededError(hasLineBreak('JIRA_BASE_URL'));
    }
    if (rawTokenVault !== undefined && /[\r\n\0]/.test(rawTokenVault)) {
      throw new SignInNeededError(hasLineBreak('JIRA_API_TOKEN'));
    }
    const vaultBase = rawBaseVault?.trim();
    const envBase = rawBaseEnv?.trim();
    const vaultToken = rawTokenVault?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new SignInNeededError(cantBeRead('JIRA_BASE_URL'));
    }
    if (vaultHasToken && !vaultToken) {
      throw new SignInNeededError(cantBeRead('JIRA_API_TOKEN'));
    }
    const tokenFromVault = Boolean(vaultToken);
    if (!tokenFromVault && !vaultBase && rawBaseEnv !== undefined && /[\r\n\0]/.test(rawBaseEnv)) {
      throw new SignInNeededError(hasLineBreak('JIRA_BASE_URL'));
    }
    if (!vaultBase && !envBase) throw new SignInNeededError(notEntered('JIRA_BASE_URL'));
    if (tokenFromVault && !vaultBase && envBase) {
      throw new SignInNeededError(addressNotSaved('JIRA_API_TOKEN', 'JIRA_BASE_URL'));
    }
    const rawBase = tokenFromVault ? rawBaseVault : (vaultBase ? rawBaseVault : rawBaseEnv);
    if (!rawBase?.trim()) throw new SignInNeededError(notEntered('JIRA_BASE_URL'));
    const token = assertResolvedCredential(tokenFromVault ? rawTokenVault : rawTokenEnv, 'JIRA_API_TOKEN');
    const vaultHasEmail = Boolean(this.options?.hasVaultKey?.('JIRA_EMAIL'));
    const rawEmailVault = this.options?.vaultSecretResolver?.('JIRA_EMAIL');
    const rawEmailEnv = this.env['JIRA_EMAIL'];
    if (rawEmailVault !== undefined && /[\r\n\0]/.test(rawEmailVault)) {
      throw new SignInNeededError(hasLineBreak('JIRA_EMAIL'));
    }
    if (vaultHasEmail && !rawEmailVault?.trim()) {
      throw new SignInNeededError(cantBeRead('JIRA_EMAIL'));
    }
    if (!tokenFromVault && !rawEmailVault?.trim() && rawEmailEnv !== undefined && /[\r\n\0]/.test(rawEmailEnv)) {
      throw new SignInNeededError(hasLineBreak('JIRA_EMAIL'));
    }
    const selectedRawEmail = tokenFromVault ? rawEmailVault : (rawEmailVault?.trim() ? rawEmailVault : rawEmailEnv);
    const email = selectedRawEmail?.trim() ? assertResolvedCredential(selectedRawEmail, 'JIRA_EMAIL') : undefined;
    if (email && email.includes(':')) {
      throw new Error('The email address for Jira can\'t have a colon in it.');
    }
    const basicEncoded = email ? Buffer.from(`${email}:${token}`).toString('base64') : undefined;
    const authHeader = basicEncoded ? `Basic ${basicEncoded}` : `Bearer ${token}`;
    return { rawBase, authHeader, secrets: basicEncoded ? [token, basicEncoded] : [token] };
  }

  /** A Jira on a server of one's own takes other calls than the one at Atlassian, which may have an address of its own too. */
  private async isOwnServer(): Promise<boolean> {
    const { rawBase } = this.access();
    const { hostname } = new URL(validateJiraBaseUrl(rawBase));
    if (hostname.endsWith('.atlassian.net') || hostname === 'api.atlassian.com') return false;
    const known = this.ownServers.get(rawBase) ?? this.request<unknown>('/rest/api/2/serverInfo')
      .then((info) => !isRecord(info) || info['deploymentType'] !== 'Cloud');
    this.ownServers.set(rawBase, known);
    return known.catch((err: unknown) => {
      this.ownServers.delete(rawBase);
      throw err;
    });
  }

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const { rawBase, authHeader, secrets } = this.access();
    try {
      const dest = await this.resolveDestination(rawBase);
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
        throw new Error(serviceMoved('Jira', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('Jira', resp, (said) => redactKnownValues(said, secrets));
      if (resp.status === 204) {
        await resp.body?.cancel().catch(() => {});
        return {} as T;
      }
      return await readBoundedJsonStrict(resp, MAX_JIRA_RESPONSE_BYTES, 'Jira response') as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), secrets));
    }
  }

  async searchIssues(input: { readonly jql: string; readonly maxResults?: number | undefined }): Promise<JiraIssueRecord[]> {
    return [...(await this.pageOfIssues(input)).items];
  }

  /** One page of what the search finds, `maxResults` of it. Without that and a cursor, all of it. */
  async pageOfIssues(input: {
    readonly jql: string;
    readonly maxResults?: number | undefined;
    readonly cursor?: string | undefined;
  }): Promise<ListPage<JiraIssueRecord>> {
    const maxResults = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.maxResults) ? input.maxResults! : 100)));
    const isOwnServer = await this.isOwnServer();
    return readListPage(input.cursor ?? (input.maxResults === undefined ? undefined : ''), async (cursor) => {
      if (isOwnServer && !/^\d{0,9}$/.test(cursor)) throw new Error('Invalid cursor for the issues of Jira');
      const startAt = Number(cursor);
      const data = await this.request<unknown>(isOwnServer ? '/rest/api/2/search' : '/rest/api/3/search/jql', {
        method: 'POST',
        body: {
          jql: input.jql.trim(), maxResults, fields: ['summary', 'status'], ...(isOwnServer ? { startAt } : cursor ? { nextPageToken: cursor } : {}),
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
    }, (issue) => issue.id);
  }

  async createIssue(input: {
    readonly projectKey: string;
    readonly summary: string;
    readonly description?: string | undefined;
    readonly issueType?: string | undefined;
  }): Promise<JiraIssueRecord> {
    const projectKey = input.projectKey.trim().toUpperCase();
    if (!PROJECT_KEY_RE.test(projectKey)) throw new Error(cantBe(input.projectKey, 'key of a project', 'Jira'));
    const summary = input.summary.trim();
    if (!summary) throw new Error('An issue in Jira needs a title.');
    const fields: Record<string, unknown> = {
      project: { key: projectKey },
      summary,
      issuetype: { name: input.issueType?.trim() || 'Task' },
    };
    const isOwnServer = await this.isOwnServer();
    if (input.description !== undefined) {
      fields['description'] = isOwnServer ? input.description : {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: input.description }] }],
      };
    }
    const rawCreated = await this.request<unknown>(`/rest/api/${isOwnServer ? 2 : 3}/issue`, {
      method: 'POST',
      body: { fields },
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

  async transitionIssue(input: { readonly issueKey: string; readonly transitionId: string }): Promise<{ readonly transitioned: boolean; readonly issueKey: string }> {
    const issueKey = input.issueKey.trim().toUpperCase();
    if (!ISSUE_KEY_RE.test(issueKey)) throw new Error(cantBe(input.issueKey, 'key of an issue', 'Jira'));
    const transitionId = input.transitionId.trim();
    if (!TRANSITION_ID_RE.test(transitionId)) throw new Error(cantBe(input.transitionId, 'number of a step', 'Jira'));
    await this.request(`/rest/api/${await this.isOwnServer() ? 2 : 3}/issue/${encodeURIComponent(issueKey)}/transitions`, {
      method: 'POST',
      body: { transition: { id: transitionId } },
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
      capabilities: ['jira.issues.search', 'jira.issues.create', 'jira.issues.transition'],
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Jira credentials.`,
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
        options?.exposure?.record(sid, 'jira', origin);
        options?.taintLedger?.recordRead(sid, 'jira', origin, text);
      };
      ctx.registerRpc({
        method: 'jira.issues.search',
        riskClass: 'network',
        description: 'Search Jira issues with JQL: all that match, or maxResults at a time with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          jql: z.string().trim().min(1).max(4_096),
          maxResults: z.number().int().min(1).max(100).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('jira.issues.search', p.sessionId);
          const { items: issues, nextCursor } = await service.pageOfIssues(p);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `${iss.key} [${iss.status}] ${iss.summary}`)
              .join('\n');
            recordRead(sid, `jira:${p.jql.trim().slice(0, 80)}`, summary);
          }
          return { issues, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'jira.issues.create',
        riskClass: 'network',
        description: 'Create a Jira issue',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1).max(20),
          summary: z.string().trim().min(1).max(512),
          description: z.string().max(65_536).optional(),
          issueType: z.string().max(100).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('jira.issues.create', p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerRpc({
        method: 'jira.issues.transition',
        riskClass: 'network',
        description: 'Transition a Jira issue to a new workflow state',
        inputSchema: z.object({
          issueKey: z.string().trim().min(1).max(32),
          transitionId: z.string().trim().min(1).max(10),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('jira.issues.transition', p.sessionId);
          return service.transitionIssue(p);
        },
      });
      ctx.registerTool?.({
        name: 'jira_issues',
        description: 'Search Jira issues using a JQL query, maxResults (default 20) at a time.',
        riskClass: 'network',
        inputSchema: z.object({
          jql: z.string().min(1).max(4_096),
          maxResults: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: () => 'Searching Jira issues',
        execute: async (i, toolCtx) => {
          const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
          const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
          if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
            return {
              output: `Refused jira_issues: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId || callerSessionId;
          if (options?.isNonOwnerSession?.(effectiveSessionId)) {
            return {
              output: 'Refused jira_issues: non-owner / peer-exposed session cannot access owner Jira credentials.',
              isError: true,
            };
          }
          if (effectiveSessionId && options?.isKnownSession && !isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused jira_issues: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = i as { jql: string; maxResults?: number; cursor?: string };
          const page = await service.pageOfIssues({ ...p, maxResults: p.maxResults ?? 20 });
          const issues = page.items;
          const output = (issues.map((x) => `- ${x.key} [${x.status}]: ${x.summary}`).join('\n') || '(no issues)') + sayMorePages(page);
          if (effectiveSessionId) {
            recordRead(effectiveSessionId, `jira:${p.jql.trim().slice(0, 80)}`, output);
          }
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
