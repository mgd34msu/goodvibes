import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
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
    throw new Error(`${envKey} contains invalid control characters`);
  }
  const val = raw?.trim();
  if (!val) throw new Error(`${envKey} is not configured`);
  if (UNRESOLVED_TOKEN_REF_RE.test(val)) {
    throw new Error(`${envKey} contains an unresolved secret reference`);
  }
  return val;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateJiraBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error('JIRA_BASE_URL contains invalid control characters');
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error('JIRA_BASE_URL contains an unresolved secret reference');
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Jira base URL');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(`Refusing to send Jira credentials over cleartext http:// to public host "${host}"; use https://`);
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
      throw new Error('JIRA_BASE_URL contains invalid control characters');
    }
    if (rawTokenVault !== undefined && /[\r\n\0]/.test(rawTokenVault)) {
      throw new Error('JIRA_API_TOKEN contains invalid control characters');
    }
    const vaultBase = rawBaseVault?.trim();
    const envBase = rawBaseEnv?.trim();
    const vaultToken = rawTokenVault?.trim();
    if (vaultHasBase && !vaultBase) {
      throw new Error('JIRA_BASE_URL is configured in the vault but could not be resolved (check external secret provider)');
    }
    if (vaultHasToken && !vaultToken) {
      throw new Error('JIRA_API_TOKEN is configured in the vault but could not be resolved (check external secret provider)');
    }
    const tokenFromVault = Boolean(vaultToken);
    if (!tokenFromVault && !vaultBase && rawBaseEnv !== undefined && /[\r\n\0]/.test(rawBaseEnv)) {
      throw new Error('JIRA_BASE_URL contains invalid control characters');
    }
    if (!vaultBase && !envBase) throw new Error('JIRA_BASE_URL is not configured');
    if (tokenFromVault && !vaultBase && envBase) {
      throw new Error(
        'Refusing to send vault-stored JIRA_API_TOKEN to ambient process.env JIRA_BASE_URL; store JIRA_BASE_URL in the encrypted vault.',
      );
    }
    const rawBase = tokenFromVault ? rawBaseVault : (vaultBase ? rawBaseVault : rawBaseEnv);
    if (!rawBase?.trim()) throw new Error('JIRA_BASE_URL is not configured');
    const token = assertResolvedCredential(tokenFromVault ? rawTokenVault : rawTokenEnv, 'JIRA_API_TOKEN');
    const vaultHasEmail = Boolean(this.options?.hasVaultKey?.('JIRA_EMAIL'));
    const rawEmailVault = this.options?.vaultSecretResolver?.('JIRA_EMAIL');
    const rawEmailEnv = this.env['JIRA_EMAIL'];
    if (rawEmailVault !== undefined && /[\r\n\0]/.test(rawEmailVault)) {
      throw new Error('JIRA_EMAIL contains invalid control characters');
    }
    if (vaultHasEmail && !rawEmailVault?.trim()) {
      throw new Error('JIRA_EMAIL is configured in the vault but could not be resolved (check external secret provider)');
    }
    if (!tokenFromVault && !rawEmailVault?.trim() && rawEmailEnv !== undefined && /[\r\n\0]/.test(rawEmailEnv)) {
      throw new Error('JIRA_EMAIL contains invalid control characters');
    }
    const selectedRawEmail = tokenFromVault ? rawEmailVault : (rawEmailVault?.trim() ? rawEmailVault : rawEmailEnv);
    const email = selectedRawEmail?.trim() ? assertResolvedCredential(selectedRawEmail, 'JIRA_EMAIL') : undefined;
    if (email && email.includes(':')) {
      throw new Error('JIRA_EMAIL must not contain ":" (invalid for HTTP Basic Auth)');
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
          throw new Error(
            `Refusing to send Jira credentials over cleartext http:// to public host "${dest.url.hostname}"; use https://`,
          );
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
        throw new Error(`Jira API redirect rejected: HTTP ${resp.status}`);
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Jira API failed: HTTP ${resp.status}`);
      }
      if (resp.status === 204) {
        await resp.body?.cancel().catch(() => {});
        return {} as T;
      }
      const json = await readBoundedJsonStrict(resp, MAX_JIRA_RESPONSE_BYTES, 'Jira response');
      return redactValue(json, 'local', { secretValues: secrets }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secrets));
    }
  }

  async searchIssues(input: { readonly jql: string; readonly maxResults?: number | undefined }): Promise<JiraIssueRecord[]> {
    const maxResults = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.maxResults) ? input.maxResults! : 25)));
    const data = await this.request<unknown>('/rest/api/3/search/jql', {
      method: 'POST',
      body: { jql: input.jql.trim(), maxResults, fields: ['summary', 'status'] },
    });
    const issues = isRecord(data) && Array.isArray(data['issues']) ? data['issues'].filter(isRecord) : [];
    return issues.map((issue) => {
      const fields = isRecord(issue['fields']) ? issue['fields'] : {};
      const status = isRecord(fields['status']) ? fields['status'] : {};
      return {
        id: String(issue['id'] ?? ''),
        key: String(issue['key'] ?? ''),
        summary: String(fields['summary'] ?? ''),
        status: String(status['name'] ?? ''),
      };
    });
  }

  async createIssue(input: {
    readonly projectKey: string;
    readonly summary: string;
    readonly description?: string | undefined;
    readonly issueType?: string | undefined;
  }): Promise<JiraIssueRecord> {
    const projectKey = input.projectKey.trim().toUpperCase();
    if (!PROJECT_KEY_RE.test(projectKey)) throw new Error(`Invalid Jira projectKey: "${redactLocalText(input.projectKey)}"`);
    const summary = input.summary.trim();
    if (!summary) throw new Error('Jira issue summary cannot be empty');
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

  async transitionIssue(input: { readonly issueKey: string; readonly transitionId: string }): Promise<{ readonly transitioned: boolean; readonly issueKey: string }> {
    const issueKey = input.issueKey.trim().toUpperCase();
    if (!ISSUE_KEY_RE.test(issueKey)) throw new Error(`Invalid Jira issueKey: "${redactLocalText(input.issueKey)}"`);
    const transitionId = input.transitionId.trim();
    if (!TRANSITION_ID_RE.test(transitionId)) throw new Error(`Invalid Jira transitionId: "${redactLocalText(input.transitionId)}"`);
    await this.request(`/rest/api/3/issue/${encodeURIComponent(issueKey)}/transitions`, {
      method: 'POST',
      body: { transition: { id: transitionId } },
    });
    return { transitioned: true, issueKey };
  }
}

export interface JiraTrackerModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
    isExposed?(sessionId: string): boolean;
    hasAnyExposed?(): boolean;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly hasAnyExposedSession?: (() => boolean) | undefined;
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
      version: '4.1.0',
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
      const assertNotExposed = (method: string, effectiveSessionId?: string): void => {
        const normalized = effectiveSessionId?.trim() ?? '';
        const checkSessionExposed =
          options?.isSessionExposed
          ?? (options?.exposure?.isExposed ? (sid: string) => options.exposure!.isExposed!(sid) : undefined);
        const checkAnyExposed =
          options?.hasAnyExposedSession
          ?? (options?.exposure?.hasAnyExposed ? () => options.exposure!.hasAnyExposed!() : undefined);
        if (normalized) {
          if (checkSessionExposed?.(normalized)) {
            throw new Error(
              `Refused ${method}: session "${normalized}" has been exposed to untrusted external content; refusing external Jira mutation.`,
            );
          }
          if (checkAnyExposed?.() && !isVerifiedSession(normalized)) {
            throw new Error(
              `Refused ${method}: unverified sessionId "${normalized}" cannot bypass active untrusted exposure.`,
            );
          }
          if (options?.isKnownSession && !isVerifiedSession(normalized)) {
            throw new Error(`Refused ${method}: unknown or closed sessionId "${normalized}".`);
          }
        } else if (checkSessionExposed?.('') || checkAnyExposed?.()) {
          throw new Error(
            `Refused ${method}: unattributed call while another session is exposed to untrusted external content; supply a clean sessionId.`,
          );
        }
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
        description: 'Search Jira issues with JQL',
        inputSchema: z.object({
          jql: z.string().trim().min(1).max(4_096),
          maxResults: z.number().int().min(1).max(100).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('jira.issues.search', p.sessionId);
          const issues = await service.searchIssues(p);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `${iss.key} [${iss.status}] ${iss.summary}`)
              .join('\n');
            recordRead(sid, `jira:${p.jql.trim().slice(0, 80)}`, summary);
          }
          return { issues };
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
          const sid = assertOwnerSession('jira.issues.create', p.sessionId);
          assertNotExposed('jira.issues.create', sid);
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
          const sid = assertOwnerSession('jira.issues.transition', p.sessionId);
          assertNotExposed('jira.issues.transition', sid);
          return service.transitionIssue(p);
        },
      });
      ctx.registerTool?.({
        name: 'jira_issues',
        description: 'Search Jira issues using a JQL query.',
        riskClass: 'network',
        inputSchema: z.object({ jql: z.string().min(1).max(4_096), maxResults: z.number().int().min(1).max(50).optional() }),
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
          const p = i as { jql: string; maxResults?: number };
          const issues = await service.searchIssues({ jql: p.jql, maxResults: p.maxResults ?? 20 });
          const output = issues.map((x) => `- ${x.key} [${x.status}]: ${x.summary}`).join('\n') || '(no issues)';
          if (effectiveSessionId) {
            recordRead(effectiveSessionId, `jira:${p.jql.trim().slice(0, 80)}`, output);
          }
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
