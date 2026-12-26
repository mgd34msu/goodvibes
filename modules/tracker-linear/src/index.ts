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
  readBoundedTextStrict,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { teamCalled, teamLine, type LinearTeam } from './teams.ts';

export type { LinearTeam } from './teams.ts';

export interface LinearIssueRecord {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

export type LinearFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_LINEAR_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LINEAR_ERROR_CHARS = 512;
const MAX_NAME_CHARS = 255;
const UNRESOLVED_TOKEN_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function validateLinearUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new Error(hasLineBreak('LINEAR_API_URL'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new Error(cantBeRead('LINEAR_API_URL'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'Linear API URL', { preserveTrailingSlash: true });
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new Error(notEncrypted('LINEAR_API_KEY', host));
    }
  }
  return safe;
}

export interface LinearTrackerServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
}

export class LinearTrackerService {
  constructor(
    private readonly fetchImpl: LinearFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: LinearTrackerServiceOptions,
  ) {}

  private async resolveDestination(rawUrl: string): Promise<ResolvedDestination> {
    const safeUrl = validateLinearUrl(rawUrl);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeUrl, 'Linear API URL', {
        preserveTrailingSlash: true,
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
      });
    }
    return { url: new URL(safeUrl), addresses: [] };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const vaultHasKey = Boolean(this.options?.hasVaultKey?.('LINEAR_API_KEY'));
    const rawVaultKey = this.options?.vaultSecretResolver?.('LINEAR_API_KEY');
    const rawEnvKey = this.env['LINEAR_API_KEY'];
    if (rawVaultKey !== undefined && /[\r\n\0]/.test(rawVaultKey)) {
      throw new Error(hasLineBreak('LINEAR_API_KEY'));
    }
    const vaultKey = rawVaultKey?.trim();
    if (vaultHasKey && !vaultKey) {
      throw new Error(cantBeRead('LINEAR_API_KEY'));
    }
    const keyFromVault = Boolean(vaultKey);
    const apiKey = assertResolvedToken(keyFromVault ? rawVaultKey : rawEnvKey, 'LINEAR_API_KEY');
    const vaultHasUrl = Boolean(this.options?.hasVaultKey?.('LINEAR_API_URL'));
    const rawVaultUrl = this.options?.vaultSecretResolver?.('LINEAR_API_URL');
    const rawEnvUrl = this.env['LINEAR_API_URL'];
    if (rawVaultUrl !== undefined && /[\r\n\0]/.test(rawVaultUrl)) {
      throw new Error(hasLineBreak('LINEAR_API_URL'));
    }
    const vaultUrl = rawVaultUrl?.trim();
    if (vaultHasUrl && !vaultUrl) {
      throw new Error(cantBeRead('LINEAR_API_URL'));
    }
    const envUrl = rawEnvUrl?.trim();
    if (keyFromVault && !vaultUrl && envUrl) {
      throw new Error(addressNotSaved('LINEAR_API_KEY', 'LINEAR_API_URL'));
    }
    if (!keyFromVault && !vaultUrl && rawEnvUrl !== undefined && /[\r\n\0]/.test(rawEnvUrl)) {
      throw new Error(hasLineBreak('LINEAR_API_URL'));
    }
    const selectedRawUrl = keyFromVault ? rawVaultUrl : (vaultUrl ? rawVaultUrl : rawEnvUrl);
    const rawUrl = selectedRawUrl?.trim() ? selectedRawUrl : 'https://api.linear.app/graphql';
    try {
      const dest = await this.resolveDestination(rawUrl);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new Error(notEncrypted('LINEAR_API_KEY', dest.url.hostname));
        }
      }
      const headers: Record<string, string> = {
        authorization: apiKey,
        'content-type': 'application/json',
      };
      const bodyStr = JSON.stringify({ query, variables });
      const signal = AbortSignal.timeout(15_000);
      const resp = this.fetchImpl === fetch && dest.addresses.length > 0
        ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'POST',
            headers,
            signal,
            body: bodyStr,
          })
        : await this.fetchImpl(dest.url.toString(), {
            method: 'POST',
            redirect: 'error',
            headers,
            signal,
            body: bodyStr,
          });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Linear', resp.status));
      }
      const rawText = await readBoundedTextStrict(resp, MAX_LINEAR_RESPONSE_BYTES, 'Linear response');
      let rawParsed: unknown = {};
      if (rawText.trim()) {
        try {
          rawParsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new ServiceRefusedError('Linear', resp.status);
          throw new Error('Linear gave an answer that GoodVibes can\'t read.');
        }
      }
      const parsed = (rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed) ? rawParsed : {}) as {
        data?: unknown;
        errors?: unknown;
      };
      if (!resp.ok || (Array.isArray(parsed.errors) && parsed.errors.length > 0)) {
        const said = Array.isArray(parsed.errors)
          ? parsed.errors
              .map((e) => (e && typeof e === 'object' && typeof (e as { message?: unknown }).message === 'string' ? (e as { message: string }).message : ''))
              .filter(Boolean)
              .join('; ')
          : '';
        if (!said) throw new ServiceRefusedError('Linear', resp.status);
        const safe = redactKnownValues(said, [apiKey]);
        throw new Error(`Linear refused this: ${safe.length > MAX_LINEAR_ERROR_CHARS ? `${firstChars(safe, MAX_LINEAR_ERROR_CHARS)}…` : safe}`);
      }
      return (parsed.data ?? {}) as T;
    } catch (err) {
      throw new Error(redactKnownValues(err instanceof Error ? err.message : String(err), [apiKey]));
    }
  }

  /** One page of what `query` lists under `name`. */
  private async nodesOf(query: string, name: string, variables: Record<string, unknown>, cursor: string): Promise<ListPage<Record<string, unknown>>> {
    const data = await this.graphql<unknown>(query, { ...variables, ...(cursor ? { after: cursor } : {}) });
    const list = isRecord(data) && isRecord(data[name]) ? data[name] : {};
    const pageInfo = isRecord(list['pageInfo']) ? list['pageInfo'] : {};
    return {
      items: Array.isArray(list['nodes']) ? list['nodes'].filter(isRecord) : [],
      nextCursor: pageInfo['hasNextPage'] === true && typeof pageInfo['endCursor'] === 'string' ? pageInfo['endCursor'] : undefined,
    };
  }

  /** All teams the token may see, by name. */
  async listTeams(): Promise<LinearTeam[]> {
    const query = `query ListTeams($first: Int!, $after: String) {
      teams(first: $first, after: $after) {
        nodes { id key name }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const { items } = await readListPage(undefined, async (cursor) => {
      const page = await this.nodesOf(query, 'teams', { first: 100 }, cursor);
      return { ...page, items: page.items.map((n) => ({ id: String(n['id'] ?? ''), key: String(n['key'] ?? ''), name: String(n['name'] ?? '') })) };
    }, (team) => team.id);
    return [...items].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The ID of a step in the workflow of the issue's team, such as Done. */
  private async stateCalled(issueId: string, asked: string): Promise<string> {
    const data = await this.graphql<unknown>(`query StatesOfIssue($id: String!) {
      issue(id: $id) { team { states(first: 250) { nodes { id name } } } }
    }`, { id: issueId });
    const issue = isRecord(data) && isRecord(data['issue']) ? data['issue'] : {};
    const team = isRecord(issue['team']) ? issue['team'] : {};
    const nodes = isRecord(team['states']) && Array.isArray(team['states']['nodes']) ? team['states']['nodes'].filter(isRecord) : [];
    const state = nodes.find((n) => String(n['name'] ?? '').trim().toLowerCase() === asked.trim().toLowerCase());
    if (state) return String(state['id'] ?? '');
    throw new Error(`The team of this issue has no step "${firstChars(asked.trim(), 120)}" at Linear. There are: ${nodes.map((n) => String(n['name'] ?? '')).join(', ')}.`);
  }

  async listIssues(input: { readonly teamKey?: string | undefined; readonly limit?: number | undefined } = {}): Promise<LinearIssueRecord[]> {
    return [...(await this.pageOfIssues(input)).items];
  }

  /** One page of the issues, `limit` of them. Without a limit and a cursor, all of them. */
  async pageOfIssues(input: {
    /** The key or the name of a team. */
    readonly teamKey?: string | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  }): Promise<ListPage<LinearIssueRecord>> {
    const first = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.limit) ? input.limit! : 100)));
    const team = input.teamKey?.trim();
    if (team === '') throw new Error(cantBe(input.teamKey!, 'key of a team', 'Linear'));
    const filter = team && { team: { or: [{ key: { eq: team.toUpperCase() } }, { name: { eqIgnoreCase: team } }] } };
    const query = `query ListIssues($first: Int!, $after: String, $filter: IssueFilter) {
      issues(first: $first, after: $after, filter: $filter) {
        nodes { id identifier title url state { name } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const page = await readListPage(input.cursor ?? (input.limit === undefined ? undefined : ''), async (cursor) => {
      const { items, nextCursor } = await this.nodesOf(query, 'issues', { first, filter: filter || undefined }, cursor);
      return {
        items: items.map((n) => {
          const stateObj = isRecord(n['state']) ? n['state'] : {};
          return {
            id: String(n['id'] ?? ''),
            identifier: String(n['identifier'] ?? ''),
            title: String(n['title'] ?? ''),
            state: String(stateObj['name'] ?? ''),
            url: String(n['url'] ?? ''),
          };
        }),
        nextCursor,
      };
    }, (issue) => issue.id);
    // A team that has no issues is something else than one that isn't there.
    if (team && !input.cursor && page.items.length === 0) teamCalled(await this.listTeams(), team);
    return page;
  }

  async createIssue(input: {
    /** Its ID, or its key or name in `team`. */
    readonly teamId?: string | undefined;
    readonly team?: string | undefined;
    readonly title: string;
    readonly description?: string | undefined;
    readonly priority?: number | undefined;
  }): Promise<LinearIssueRecord> {
    const teamId = input.teamId?.trim() || teamCalled(await this.listTeams(), input.team ?? '').id;
    const mutation = `mutation CreateIssue($input: IssueCreateInput!) {
      issueCreate(input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const data = await this.graphql<unknown>(mutation, {
      input: {
        teamId,
        title: input.title.trim(),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
      },
    });
    const issueCreate = isRecord(data) && isRecord(data['issueCreate']) ? data['issueCreate'] : undefined;
    const issue = issueCreate?.['success'] === true && isRecord(issueCreate['issue']) ? issueCreate['issue'] : undefined;
    if (!issue) {
      throw new Error('Linear did not add the issue and gave no reason.');
    }
    const stateObj = isRecord(issue['state']) ? issue['state'] : {};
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
    /** The ID of the step it goes to, or the name of it in `state`. */
    readonly stateId?: string | undefined;
    readonly state?: string | undefined;
  }): Promise<LinearIssueRecord> {
    const stateId = input.stateId?.trim() ?? (input.state === undefined ? undefined : await this.stateCalled(input.id.trim(), input.state));
    const mutation = `mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
      issueUpdate(id: $id, input: $input) {
        success
        issue { id identifier title url state { name } }
      }
    }`;
    const patch: Record<string, unknown> = {};
    if (input.title !== undefined) patch['title'] = input.title.trim();
    if (input.description !== undefined) patch['description'] = input.description;
    if (stateId !== undefined) patch['stateId'] = stateId;
    const data = await this.graphql<unknown>(mutation, {
      id: input.id.trim(),
      input: patch,
    });
    const issueUpdate = isRecord(data) && isRecord(data['issueUpdate']) ? data['issueUpdate'] : undefined;
    const issue = issueUpdate?.['success'] === true && isRecord(issueUpdate['issue']) ? issueUpdate['issue'] : undefined;
    if (!issue) {
      throw new Error('Linear did not change the issue and gave no reason.');
    }
    const stateObj = isRecord(issue['state']) ? issue['state'] : {};
    return {
      id: String(issue['id'] ?? input.id),
      identifier: String(issue['identifier'] ?? ''),
      title: String(issue['title'] ?? ''),
      state: String(stateObj['name'] ?? ''),
      url: String(issue['url'] ?? ''),
    };
  }
}

export interface LinearTrackerModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

export function createLinearTrackerModule(
  service = new LinearTrackerService(),
  options?: LinearTrackerModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'tracker-linear',
      name: 'Linear Issue Tracker',
      version: '4.4.0',
      kind: 'tool-pack',
      description: 'List, create, and update Linear issues via the Linear GraphQL API',
      capabilities: ['linear.teams.list', 'linear.issues.list', 'linear.issues.create', 'linear.issues.update'],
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
            `Refused ${method}: non-owner / peer-exposed session "${effectiveSessionId || '(unattributed)'}" cannot access owner Linear credentials.`,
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
        options?.exposure?.record(sid, 'linear', origin);
        options?.taintLedger?.recordRead(sid, 'linear', origin, text);
      };
      ctx.registerRpc({
        method: 'linear.teams.list',
        riskClass: 'network',
        description: 'List all Linear teams with their IDs, keys and names',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.teams.list', p?.sessionId);
          const teams = await service.listTeams();
          recordRead(sid, 'linear:teams', teams.map(teamLine).join('\n'));
          return { teams };
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.list',
        riskClass: 'network',
        description: 'List Linear issues, optionally only of the team with a key or name: all of them, or limit at a time with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          teamKey: z.string().max(MAX_NAME_CHARS).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.issues.list', p?.sessionId);
          const { items: issues, nextCursor } = await service.pageOfIssues(p ?? {});
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `${iss.identifier} [${iss.state}] ${iss.title} ${iss.url}`)
              .join('\n');
            recordRead(sid, `linear:${p?.teamKey?.trim() || 'all'}`, summary);
          }
          return { issues, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.create',
        riskClass: 'network',
        description: 'Create a Linear issue for a team: teamId, or its key or name as team',
        inputSchema: z.object({
          teamId: z.string().trim().min(1).max(128).optional(),
          team: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
          title: z.string().trim().min(1).max(512),
          description: z.string().max(65_536).optional(),
          priority: z.number().int().min(0).max(4).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).refine(({ teamId, team }) => (teamId ?? team) !== undefined, 'Name the team the issue is for.'),
        handler: async (p) => {
          assertOwnerSession('linear.issues.create', p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.update',
        riskClass: 'network',
        description: 'Update a Linear issue; stateId moves it to a step of the workflow, or the name of the step as state',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128),
          title: z.string().trim().min(1).max(512).optional(),
          description: z.string().max(65_536).optional(),
          stateId: z.string().trim().min(1).max(128).optional(),
          state: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = assertOwnerSession('linear.issues.update', p.sessionId);
          const updated = await service.updateIssue(p);
          const summary = `${updated.identifier} [${updated.state}] ${updated.title} ${updated.url}`.trim();
          recordRead(sid, `linear:issue:${updated.id || p.id}`, summary);
          return updated;
        },
      });
      /** The session a tool runs in, or why it may not. */
      const sessionOfTool = (tool: string, toolCtx: { readonly sessionId?: string | undefined } | undefined): { readonly sessionId: string; readonly refused?: string } => {
        const toolSessionId = toolCtx?.sessionId?.trim() ?? '';
        const callerSessionId = options?.resolveCallerSessionId?.()?.trim() ?? '';
        const sessionId = toolSessionId || callerSessionId;
        if (callerSessionId && toolSessionId && toolSessionId !== callerSessionId) {
          return { sessionId, refused: `Refused ${tool}: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".` };
        }
        if (options?.isNonOwnerSession?.(sessionId)) {
          return { sessionId, refused: `Refused ${tool}: non-owner / peer-exposed session cannot access owner Linear credentials.` };
        }
        if (sessionId && options?.isKnownSession && !isVerifiedSession(sessionId)) {
          return { sessionId, refused: `Refused ${tool}: unknown or closed sessionId "${sessionId}".` };
        }
        return { sessionId };
      };
      ctx.registerTool?.({
        name: 'linear_teams',
        description: 'List the teams at Linear, each with its key.',
        riskClass: 'network',
        inputSchema: z.object({}),
        activityLabel: () => 'Reading the teams at Linear',
        execute: async (_, toolCtx) => {
          const { sessionId, refused } = sessionOfTool('linear_teams', toolCtx);
          if (refused) return { output: refused, isError: true };
          const teams = await service.listTeams();
          const output = teams.map((team) => `- ${teamLine(team)}`).join('\n') || '(no teams)';
          recordRead(sessionId, 'linear:teams', output);
          return { output, detail: teams.length === 1 ? '1 team' : `${teams.length} teams` };
        },
      });
      ctx.registerTool?.({
        name: 'linear_issues',
        description: 'List or search Linear issues, limit (default 25) at a time. teamKey is the key or the name of a team.',
        riskClass: 'network',
        inputSchema: z.object({
          teamKey: z.string().max(MAX_NAME_CHARS).optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: () => 'Querying Linear issues',
        execute: async (i, toolCtx) => {
          const { sessionId: effectiveSessionId, refused } = sessionOfTool('linear_issues', toolCtx);
          if (refused) return { output: refused, isError: true };
          const p = i as { teamKey?: string; limit?: number; cursor?: string };
          const page = await service.pageOfIssues({ ...p, limit: p.limit ?? 25 });
          const issues = page.items;
          const output = (issues.map((x) => `- ${x.identifier} [${x.state}]: ${x.title}`).join('\n') || '(no issues)') + sayMorePages(page);
          if (effectiveSessionId) {
            recordRead(effectiveSessionId, `linear:${p.teamKey?.trim() || 'all'}`, output);
          }
          return { output, detail: `${issues.length} issues` };
        },
      });
    },
  });
}
