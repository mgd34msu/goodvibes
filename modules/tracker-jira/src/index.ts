import { z } from 'zod';
import {
  addressNotSaved,
  cantBe,
  cantBeRead,
  defineModule,
  firstChars,
  type GoodVibesModule,
  hasLineBreak,
  type ListPage,
  notEncrypted,
  notEntered,
  readListPage,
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
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';

export interface JiraIssueRecord {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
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
    throw new Error(hasLineBreak(envKey));
  }
  const val = raw?.trim();
  if (!val) throw new Error(notEntered(envKey));
  if (UNRESOLVED_TOKEN_REF_RE.test(val)) {
    throw new Error(cantBeRead(envKey));
  }
  return val;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateJiraBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(hasLineBreak('JIRA_BASE_URL'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error(cantBeRead('JIRA_BASE_URL'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Jira base URL');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(notEncrypted('JIRA_API_TOKEN', host));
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

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const vaultHasBase = Boolean(this.options?.hasVaultKey?.('JIRA_BASE_URL'));
    const vaultHasToken = Boolean(this.options?.hasVaultKey?.('JIRA_API_TOKEN'));
    const rawBaseVault = this.options?.vaultSecretResolver?.('JIRA_BASE_URL');
    const rawBaseEnv = this.env['JIRA_BASE_URL'];
    const rawTokenVault = this.options?.vaultSecretResolver?.('JIRA_API_TOKEN');
    const rawTokenEnv = this.env['JIRA_API_TOKEN'];
    if (rawBaseVault !== undefined && /[\r\n\0]/.test(rawBaseVault)) {
      throw new Error(hasLineBreak('JIRA_BASE_URL'));
    }
    if (rawTokenVault !== undefined && /[\r\n\0]/.test(rawTokenVault)) {
      throw new Error(hasLineBreak('JIRA_API_TOKEN'));
    }
    const vaultBase = rawBaseVault?.trim();
    const envBase = rawBaseEnv?.trim();
    const vaultToken = rawTokenVault?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error(cantBeRead('JIRA_BASE_URL'));
    }
    if (vaultHasToken && !vaultToken) {
      throw new Error(cantBeRead('JIRA_API_TOKEN'));
    }
    const tokenFromVault = Boolean(vaultToken);
    if (!tokenFromVault && !vaultBase && rawBaseEnv !== undefined && /[\r\n\0]/.test(rawBaseEnv)) {
      throw new Error(hasLineBreak('JIRA_BASE_URL'));
    }
    if (!vaultBase && !envBase) throw new Error(notEntered('JIRA_BASE_URL'));
    if (tokenFromVault && !vaultBase && envBase) {
      throw new Error(addressNotSaved('JIRA_API_TOKEN', 'JIRA_BASE_URL'));
    }
    const rawBase = tokenFromVault ? rawBaseVault : (vaultBase ? rawBaseVault : rawBaseEnv);
    if (!rawBase?.trim()) throw new Error(notEntered('JIRA_BASE_URL'));
    const token = assertResolvedCredential(tokenFromVault ? rawTokenVault : rawTokenEnv, 'JIRA_API_TOKEN');
    const vaultHasEmail = Boolean(this.options?.hasVaultKey?.('JIRA_EMAIL'));
    const rawEmailVault = this.options?.vaultSecretResolver?.('JIRA_EMAIL');
    const rawEmailEnv = this.env['JIRA_EMAIL'];
    if (rawEmailVault !== undefined && /[\r\n\0]/.test(rawEmailVault)) {
      throw new Error(hasLineBreak('JIRA_EMAIL'));
    }
    if (vaultHasEmail && !rawEmailVault?.trim()) {
      throw new Error(cantBeRead('JIRA_EMAIL'));
    }
    if (!tokenFromVault && !rawEmailVault?.trim() && rawEmailEnv !== undefined && /[\r\n\0]/.test(rawEmailEnv)) {
      throw new Error(hasLineBreak('JIRA_EMAIL'));
    }
    const selectedRawEmail = tokenFromVault ? rawEmailVault : (rawEmailVault?.trim() ? rawEmailVault : rawEmailEnv);
    const email = selectedRawEmail?.trim() ? assertResolvedCredential(selectedRawEmail, 'JIRA_EMAIL') : undefined;
    if (email && email.includes(':')) {
      throw new Error('The email address for Jira can\'t have a colon in it.');
    }
    const basicEncoded = email ? Buffer.from(`${email}:${token}`).toString('base64') : undefined;
    const authHeader = basicEncoded ? `Basic ${basicEncoded}` : `Bearer ${token}`;
    const secrets = basicEncoded ? [token, basicEncoded] : [token];

    try {
      const dest = await this.resolveDestination(rawBase);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(notEncrypted('JIRA_API_TOKEN', dest.url.hostname));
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
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new ServiceRefusedError('Jira', resp.status);
      }
      if (resp.status === 204) {
        await resp.body?.cancel().catch(() => {});
        return {} as T;
      }
      return await readBoundedJsonStrict(resp, MAX_JIRA_RESPONSE_BYTES, 'Jira response') as T;
    } catch (err) {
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
    return readListPage(input.cursor ?? (input.maxResults === undefined ? undefined : ''), async (cursor) => {
      const data = await this.request<unknown>('/rest/api/3/search/jql', {
        method: 'POST',
        body: { jql: input.jql.trim(), maxResults, fields: ['summary', 'status'], ...(cursor ? { nextPageToken: cursor } : {}) },
      });
      const answer = isRecord(data) ? data : {};
      const issues = Array.isArray(answer['issues']) ? answer['issues'].filter(isRecord) : [];
      return {
        items: issues.map((issue) => {
          const fields = isRecord(issue['fields']) ? issue['fields'] : {};
          const status = isRecord(fields['status']) ? fields['status'] : {};
          return {
            id: String(issue['id'] ?? ''),
            key: String(issue['key'] ?? ''),
            summary: String(fields['summary'] ?? ''),
            status: String(status['name'] ?? ''),
          };
        }),
        nextCursor: answer['isLast'] !== true && typeof answer['nextPageToken'] === 'string' ? answer['nextPageToken'] : undefined,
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
    if (input.description !== undefined) {
      fields['description'] = {
        type: 'doc',
        version: 1,
        content: [{ type: 'paragraph', content: [{ type: 'text', text: input.description }] }],
      };
    }
    const rawCreated = await this.request<unknown>('/rest/api/3/issue', {
      method: 'POST',
      body: { fields },
    });
    const created = isRecord(rawCreated) ? rawCreated : {};
    return {
      id: String(created['id'] ?? ''),
      key: String(created['key'] ?? ''),
      summary,
      status: 'Open',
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
    const issueKey = input.issueKey.trim().toUpperCase();
    if (!ISSUE_KEY_RE.test(issueKey)) throw new Error(cantBe(input.issueKey, 'key of an issue', 'Jira'));
    const path = `/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`;
    const transitionId = input.transitionId?.trim() ?? await this.transitionTo(path, input.to ?? '');
    if (!TRANSITION_ID_RE.test(transitionId)) throw new Error(cantBe(transitionId, 'number of a step', 'Jira'));
    await this.request(path, {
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
        description: 'Transition a Jira issue to a new workflow state: transitionId, or the name of the step or the status as to',
        inputSchema: z.object({
          issueKey: z.string().trim().min(1).max(32),
          transitionId: z.string().trim().min(1).max(10).optional(),
          to: z.string().trim().min(1).max(255).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).refine(({ transitionId, to }) => (transitionId ?? to) !== undefined, 'Name the status the issue goes to.'),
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
