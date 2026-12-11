import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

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

function validateJiraBaseUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Jira base URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in Jira base URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Query parameters and fragments are not allowed in Jira base URL');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    host === '169.254.169.254'
    || host.startsWith('169.254.')
    || host.includes('169.254.')
    || host.includes('a9fe:')
    || host === '100.100.100.200'
    || host.includes('6464:64c8')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'fd00:ec2::254'
  ) {
    throw new Error(`Blocked cloud metadata host in Jira base URL: ${host}`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

async function readBoundedJson(resp: Response, maxBytes: number): Promise<unknown> {
  if (!resp.body) return {};
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Jira response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return {};
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  const text = new TextDecoder().decode(combined).trim();
  return text ? (JSON.parse(text) ?? {}) : {};
}

export class JiraTrackerService {
  constructor(
    private readonly fetchImpl: JiraFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private async request<T>(path: string, init?: { readonly method?: string; readonly body?: unknown }): Promise<T> {
    const rawBase = this.env['JIRA_BASE_URL']?.trim();
    const token = this.env['JIRA_API_TOKEN']?.trim();
    if (!rawBase) throw new Error('JIRA_BASE_URL is not configured');
    if (!token) throw new Error('JIRA_API_TOKEN is not configured');
    const baseUrl = validateJiraBaseUrl(rawBase);
    const email = this.env['JIRA_EMAIL']?.trim();
    const basicEncoded = email ? Buffer.from(`${email}:${token}`).toString('base64') : undefined;
    const authHeader = basicEncoded ? `Basic ${basicEncoded}` : `Bearer ${token}`;
    const secrets = basicEncoded ? [token, basicEncoded] : [token];

    try {
      const resp = await this.fetchImpl(`${baseUrl}${path}`, {
        method: init?.method ?? 'GET',
        redirect: 'error',
        headers: {
          authorization: authHeader,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
      if (!resp.ok) throw new Error(`Jira API failed: HTTP ${resp.status}`);
      if (resp.status === 204) return {} as T;
      const json = await readBoundedJson(resp, MAX_JIRA_RESPONSE_BYTES);
      return redactValue(json, 'local', { secretValues: secrets }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), secrets));
    }
  }

  async searchIssues(input: { readonly jql: string; readonly maxResults?: number | undefined }): Promise<JiraIssueRecord[]> {
    const maxResults = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.maxResults) ? input.maxResults! : 25)));
    const data = await this.request<{ issues?: Array<Record<string, unknown>> }>('/rest/api/3/search/jql', {
      method: 'POST',
      body: { jql: input.jql.trim(), maxResults, fields: ['summary', 'status'] },
    });
    return (data.issues ?? []).map((issue) => {
      const fields = (issue['fields'] ?? {}) as Record<string, unknown>;
      const status = (fields['status'] ?? {}) as Record<string, unknown>;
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
    const created = await this.request<Record<string, unknown>>('/rest/api/3/issue', {
      method: 'POST',
      body: { fields },
    });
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

export function createJiraTrackerModule(service = new JiraTrackerService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'tracker-jira',
      name: 'Jira Issue Tracker',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Search, create, and transition Jira issues via Jira REST API v3',
      capabilities: ['jira.issues.search', 'jira.issues.create', 'jira.issues.transition'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'jira.issues.search',
        riskClass: 'read',
        description: 'Search Jira issues with JQL',
        inputSchema: z.object({ jql: z.string().trim().min(1), maxResults: z.number().int().min(1).max(100).optional() }),
        handler: async (p) => ({ issues: await service.searchIssues(p) }),
      });
      ctx.registerRpc({
        method: 'jira.issues.create',
        riskClass: 'network',
        description: 'Create a Jira issue',
        inputSchema: z.object({
          projectKey: z.string().trim().min(1),
          summary: z.string().trim().min(1),
          description: z.string().optional(),
          issueType: z.string().optional(),
        }),
        handler: async (p) => service.createIssue(p),
      });
      ctx.registerRpc({
        method: 'jira.issues.transition',
        riskClass: 'network',
        description: 'Transition a Jira issue to a new workflow state',
        inputSchema: z.object({ issueKey: z.string().trim().min(1), transitionId: z.string().trim().min(1) }),
        handler: async (p) => service.transitionIssue(p),
      });
    },
  });
}
