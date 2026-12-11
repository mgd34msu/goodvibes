import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText, redactValue } from '@goodvibes/redaction';

export interface LinearIssueRecord {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

export type LinearFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_LINEAR_RESPONSE_BYTES = 2 * 1024 * 1024;
const TEAM_KEY_RE = /^[A-Z0-9_-]{1,20}$/;

function validateLinearUrl(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Linear API URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Embedded credentials are not allowed in Linear API URL');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('Query parameters and fragments are not allowed in Linear API URL');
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
    throw new Error(`Blocked cloud metadata host in Linear API URL: ${host}`);
  }
  return `${parsed.origin}${parsed.pathname}`;
}

async function readBoundedText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) return '';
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
        throw new Error(`Linear response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return '';
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(combined);
}

export class LinearTrackerService {
  constructor(
    private readonly fetchImpl: LinearFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const apiKey = this.env['LINEAR_API_KEY']?.trim();
    if (!apiKey) throw new Error('LINEAR_API_KEY is not configured');
    const url = validateLinearUrl(this.env['LINEAR_API_URL']?.trim() || 'https://api.linear.app/graphql');
    try {
      const resp = await this.fetchImpl(url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          authorization: apiKey,
          'content-type': 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({ query, variables }),
      });
      const rawText = await readBoundedText(resp, MAX_LINEAR_RESPONSE_BYTES);
      let rawParsed: unknown = {};
      if (rawText.trim()) {
        try {
          rawParsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new Error(`Linear API error: HTTP ${resp.status}`);
          throw new Error('Linear API returned malformed JSON');
        }
      }
      const parsed = (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed) ? rawParsed : {}) as {
        data?: unknown;
        errors?: unknown;
      };
      if (!resp.ok || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) {
        const msg = Array.isArray(parsed.errors)
          ? parsed.errors
              .map((e) => (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''))
              .filter(Boolean)
              .join('; ') || `HTTP ${resp.status}`
          : `HTTP ${resp.status}`;
        throw new Error(`Linear API error: ${msg}`);
      }
      return redactValue(parsed.data ?? {}, 'local', { secretValues: [apiKey] }) as T;
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
    }
  }

  async listIssues(input: { readonly teamKey?: string | undefined; readonly limit?: number | undefined } = {}): Promise<LinearIssueRecord[]> {
    const first = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.limit) ? input.limit! : 25)));
    let filter: Record<string, unknown> | undefined;
    if (input.teamKey !== undefined) {
      const key = input.teamKey.trim().toUpperCase();
      if (!TEAM_KEY_RE.test(key)) throw new Error(`Invalid Linear teamKey: "${redactLocalText(input.teamKey)}"`);
      filter = { team: { key: { eq: key } } };
    }
    const query = `query ListIssues($first: Int!, $filter: IssueFilter) {
      issues(first: $first, filter: $filter) {
        nodes { id identifier title url state { name } }
      }
    }`;
    const data = await this.graphql<{ issues?: { nodes?: Array<Record<string, unknown>> } }>(query, { first, filter });
    const nodes = data.issues?.nodes ?? [];
    return nodes.map((n) => {
      const stateObj = (n['state'] ?? {}) as Record<string, unknown>;
      return {
        id: String(n['id'] ?? ''),
        identifier: String(n['identifier'] ?? ''),
        title: String(n['title'] ?? ''),
        state: String(stateObj['name'] ?? ''),
        url: String(n['url'] ?? ''),
      };
    });
  }

  async createIssue(input: {
    readonly teamId: string;
    readonly title: string;
    readonly description?: string | undefined;
    readonly priority?: number | undefined;
  }): Promise<LinearIssueRecord> {
    const mutation = `mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const data = await this.graphql<{ issueCreate?: { success?: boolean; issue?: Record<string, unknown> } }>(mutation, {
      input: {
        teamId: input.teamId.trim(),
        title: input.title.trim(),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
      },
    });
    if (!data.issueCreate?.success || !data.issueCreate.issue) {
      throw new Error('Linear issueCreate did not succeed');
    }
    const issue = data.issueCreate.issue;
    const stateObj = (issue['state'] ?? {}) as Record<string, unknown>;
    return {
      id: String(issue['id'] ?? ''),
      identifier: String(issue['identifier'] ?? ''),
      title: String(issue['title'] ?? input.title),
      state: String(stateObj['name'] ?? ''),
      url: String(issue['url'] ?? ''),
    };
  }

  async updateIssue(input: {
    readonly id: string;
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    readonly stateId?: string | undefined;
  }): Promise<LinearIssueRecord> {
    const mutation = `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch['title'] = input.title.trim();
    if (input.description !== undefined) patch['description'] = input.description;
    if (input.stateId !== undefined) patch['stateId'] = input.stateId.trim();
    const data = await this.graphql<{ issueUpdate?: { success?: boolean; issue?: Record<string, unknown> } }>(mutation, {
      id: input.id.trim(),
      input: patch,
    });
    if (!data.issueUpdate?.success || !data.issueUpdate.issue) {
      throw new Error('Linear issueUpdate did not succeed');
    }
    const issue = data.issueUpdate.issue;
    const stateObj = (issue['state'] ?? {}) as Record<string, unknown>;
    return {
      id: String(issue['id'] ?? input.id),
      identifier: String(issue['identifier'] ?? ''),
      title: String(issue['title'] ?? ''),
      state: String(stateObj['name'] ?? ''),
      url: String(issue['url'] ?? ''),
    };
  }
}

export function createLinearTrackerModule(service = new LinearTrackerService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'tracker-linear',
      name: 'Linear Issue Tracker',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'List, create, and update Linear issues via the Linear GraphQL API',
      capabilities: ['linear.issues.list', 'linear.issues.create', 'linear.issues.update'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'linear.issues.list',
        riskClass: 'read',
        description: 'List Linear issues optionally filtered by team key',
        inputSchema: z.object({ teamKey: z.string().optional(), limit: z.number().int().min(1).max(100).optional() }).optional(),
        handler: async (p) => ({ issues: await service.listIssues(p ?? {}) }),
      });
      ctx.registerRpc({
        method: 'linear.issues.create',
        riskClass: 'network',
        description: 'Create a Linear issue',
        inputSchema: z.object({
          teamId: z.string().trim().min(1),
          title: z.string().trim().min(1),
          description: z.string().optional(),
          priority: z.number().int().min(0).max(4).optional(),
        }),
        handler: async (p) => service.createIssue(p),
      });
      ctx.registerRpc({
        method: 'linear.issues.update',
        riskClass: 'network',
        description: 'Update a Linear issue',
        inputSchema: z.object({
          id: z.string().trim().min(1),
          title: z.string().trim().min(1).optional(),
          description: z.string().optional(),
          stateId: z.string().trim().min(1).optional(),
        }),
        handler: async (p) => service.updateIssue(p),
      });
    },
  });
}
