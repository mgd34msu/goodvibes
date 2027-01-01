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
  readListPage,
  RefusedError,
  sayMorePages,
  serviceMoved,
  ServiceRefusedError,
  signInFor,
  SignInNeededError,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  readBoundedTextStrict,
  requestFromService,
  resolveSafeServiceDestination,
  UnreadableAnswerError,
  whyServiceFailed,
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

export interface LinearIssueDetail extends LinearIssueRecord {
  /** In Markdown. */
  readonly description: string;
  readonly stateId: string;
  /** What its status can be, in the order of the work. */
  readonly states: ReadonlyArray<{ readonly id: string; readonly name: string }>;
}

/** How far the work is with each kind of status that Linear has. Any other comes after them. */
const STATE_TYPES: readonly string[] = ['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled', 'duplicate'];

export type LinearFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_LINEAR_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LINEAR_ERROR_CHARS = 512;
const MAX_NAME_CHARS = 255;
const MAX_WORDS_CHARS = 4_096;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

const recordOf = (issue: Record<string, unknown>): LinearIssueRecord => ({
  id: String(issue['id'] ?? ''),
  identifier: String(issue['identifier'] ?? ''),
  title: String(issue['title'] ?? ''),
  state: isRecord(issue['state']) ? String(issue['state']['name'] ?? '') : '',
  url: String(issue['url'] ?? ''),
});

const wholeIssue = ({ identifier, state, title, url, states, description }: LinearIssueDetail): string => [
  `${identifier} [${state}]: ${title}`,
  url,
  `Its status can be: ${states.map(({ name }) => name).join(', ')}`,
  '',
  description || '(no description)',
].join('\n');

/** What Linear is asked for the issues with this word, which can also be the number of one, such as ENG-12. */
function withWord(word: string): Record<string, unknown> {
  const [, team, number] = /^([a-z][a-z0-9]*)-(\d{1,9})$/i.exec(word) ?? [];
  return {
    or: [
      { title: { containsIgnoreCase: word } },
      { description: { containsIgnoreCase: word } },
      ...(team && number ? [{ team: { key: { eq: team.toUpperCase() } }, number: { eq: Number(number) } }] : []),
    ],
  };
}

function validateLinearUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('LINEAR_API_URL'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('LINEAR_API_URL'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'the address of Linear', { preserveTrailingSlash: true });
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('LINEAR_API_KEY', host));
    }
  }
  return safe;
}

export interface LinearTrackerServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly stop?: AbortSignal | undefined;
}

export class LinearTrackerService {
  constructor(
    private readonly fetchImpl: LinearFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: LinearTrackerServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. */
  until(stop: AbortSignal | undefined): LinearTrackerService {
    return stop ? new LinearTrackerService(this.fetchImpl, this.env, { ...this.options, stop }) : this;
  }

  private async resolveDestination(rawUrl: string): Promise<ResolvedDestination> {
    const safeUrl = validateLinearUrl(rawUrl);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeUrl, 'the address of Linear', {
        preserveTrailingSlash: true,
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        signal: this.options?.stop,
      });
    }
    return { url: new URL(safeUrl), addresses: [] };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
    const { token: apiKey, address } = signInFor('LINEAR_API_KEY', {
      env: this.env,
      saved: this.options?.vaultSecretResolver,
      isSaved: this.options?.hasVaultKey,
      outsideKey: this.options?.outsideKey,
    });
    try {
      const dest = await this.resolveDestination(address);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('LINEAR_API_KEY', dest.url.hostname));
        }
      }
      const headers: Record<string, string> = {
        authorization: apiKey,
        'content-type': 'application/json',
      };
      const resp = await requestFromService('Linear', dest.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('Linear', resp.status));
      }
      const rawText = await readBoundedTextStrict(resp, MAX_LINEAR_RESPONSE_BYTES, 'The answer of Linear');
      let rawParsed: unknown = {};
      if (rawText.trim()) {
        try {
          rawParsed = JSON.parse(rawText);
        } catch {
          if (!resp.ok) throw new ServiceRefusedError('Linear', resp.status);
          throw new UnreadableAnswerError('Linear', rawText);
        }
      } else if (resp.ok) {
        throw new UnreadableAnswerError('Linear', rawText);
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
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, query.startsWith('mutation')), [apiKey]));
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

  /** One issue with its text and what its status can be. `id` is its ID or its number, such as ENG-12. */
  async readIssue(id: string): Promise<LinearIssueDetail> {
    const data = await this.graphql<unknown>(`query ReadIssue($id: String!) {
      issue(id: $id) {
        id identifier title url description
        state { id name }
        team { states(first: 250) { nodes { id name type position } } }
      }
    }`, { id: id.trim() });
    const issue = isRecord(data) && isRecord(data['issue']) ? data['issue'] : undefined;
    if (!issue) throw new Error(`There is no issue "${firstChars(id.trim(), 120)}" at Linear, or your key may not see it.`);
    const team = isRecord(issue['team']) ? issue['team'] : {};
    const nodes = isRecord(team['states']) && Array.isArray(team['states']['nodes']) ? team['states']['nodes'].filter(isRecord) : [];
    const placeOf = ({ type }: Record<string, unknown>): number => (
      STATE_TYPES.includes(String(type)) ? STATE_TYPES.indexOf(String(type)) : STATE_TYPES.length
    );
    return {
      ...recordOf(issue),
      description: String(issue['description'] ?? ''),
      stateId: isRecord(issue['state']) ? String(issue['state']['id'] ?? '') : '',
      states: nodes
        .sort((a, b) => placeOf(a) - placeOf(b) || Number(a['position'] ?? 0) - Number(b['position'] ?? 0))
        .map((state) => ({ id: String(state['id'] ?? ''), name: String(state['name'] ?? '') })),
    };
  }

  /** The ID of a status in the team of the issue, such as Done. */
  private async stateCalled(issueId: string, asked: string): Promise<string> {
    const { states } = await this.readIssue(issueId);
    const state = states.find(({ name }) => name.trim().toLowerCase() === asked.trim().toLowerCase());
    if (state) return state.id;
    throw new Error(`The team of this issue has no status "${firstChars(asked.trim(), 120)}" at Linear. There are: ${states.map(({ name }) => name).join(', ')}.`);
  }

  async listIssues(input: { readonly teamKey?: string | undefined; readonly words?: string | undefined; readonly limit?: number | undefined } = {}): Promise<LinearIssueRecord[]> {
    return [...(await this.pageOfIssues(input)).items];
  }

  /** One page of the issues, `limit` of them. Without a limit and a cursor, all of them. */
  async pageOfIssues(input: {
    /** The key or the name of a team. */
    readonly teamKey?: string | undefined;
    /** Only those that have each of these words in their title or their description, or as their number. */
    readonly words?: string | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
  }): Promise<ListPage<LinearIssueRecord>> {
    const first = Math.max(1, Math.min(100, Math.floor(Number.isFinite(input.limit) ? input.limit! : 100)));
    const team = input.teamKey?.trim();
    if (team === '') throw new Error(cantBe(input.teamKey!, 'key of a team', 'Linear'));
    const words = (input.words ?? '').split(/\s+/).filter(Boolean);
    const filter = {
      ...(team ? { team: { or: [{ key: { eq: team.toUpperCase() } }, { name: { eqIgnoreCase: team } }] } } : {}),
      ...(words.length > 0 ? { and: words.map(withWord) } : {}),
    };
    const query = `query ListIssues($first: Int!, $after: String, $filter: IssueFilter) {
      issues(first: $first, after: $after, filter: $filter) {
        nodes { id identifier title url state { name } }
        pageInfo { hasNextPage endCursor }
      }
    }`;
    const page = await readListPage(input.cursor ?? (input.limit === undefined ? undefined : ''), async (cursor) => {
      const { items, nextCursor } = await this.nodesOf(query, 'issues', { first, ...(Object.keys(filter).length > 0 ? { filter } : {}) }, cursor);
      return { items: items.map(recordOf), nextCursor };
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
    return recordOf({ title: input.title, ...issue });
  }

  async updateIssue(input: {
    /** Or its number, such as ENG-12. */
    readonly id: string;
    readonly title?: string | undefined;
    readonly description?: string | undefined;
    /** The ID of the status it gets, or the name of it in `state`. */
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
    return recordOf({ id: input.id, ...issue });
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
      version: '4.7.1',
      kind: 'tool-pack',
      description: 'List, create, and update Linear issues via the Linear GraphQL API',
      capabilities: ['linear.teams.list', 'linear.issues.list', 'linear.issues.get', 'linear.issues.create', 'linear.issues.update'],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your Linear account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
        options?.exposure?.record(sid, 'linear', origin);
        options?.taintLedger?.recordRead(sid, 'linear', origin, text);
      };
      ctx.registerRpc({
        method: 'linear.teams.list',
        riskClass: 'network',
        description: 'List all Linear teams with their IDs, keys and names',
        inputSchema: z.object({ sessionId: z.string().trim().min(1).max(256).optional() }).optional(),
        handler: async (p) => {
          const sid = chats.ofCall(p?.sessionId);
          const teams = await service.listTeams();
          recordRead(sid, 'linear:teams', teams.map(teamLine).join('\n'));
          return { teams };
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.list',
        riskClass: 'network',
        description: 'List Linear issues, optionally only of the team with a key or name, and only those with all of these words in their title or description: all of them, or limit at a time with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          teamKey: z.string().max(MAX_NAME_CHARS).optional(),
          words: z.string().max(MAX_WORDS_CHARS).optional(),
          limit: z.number().int().min(1).max(100).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }).optional(),
        handler: async (p, call) => {
          const sid = chats.ofCall(p?.sessionId);
          const { items: issues, nextCursor } = await service.until(call?.signal).pageOfIssues(p ?? {});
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
        method: 'linear.issues.get',
        riskClass: 'network',
        description: 'Read one Linear issue by its ID or its number, such as ENG-12, with its description and what its status can be',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const issue = await service.until(call?.signal).readIssue(p.id);
          recordRead(sid, `linear:issue:${issue.id}`, wholeIssue(issue));
          return issue;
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
          chats.ofCall(p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerRpc({
        method: 'linear.issues.update',
        riskClass: 'network',
        description: 'Update a Linear issue, whose id is its ID or its number, such as ENG-12: its title, its description, and its status with stateId, or the name of it as state',
        inputSchema: z.object({
          id: z.string().trim().min(1).max(128),
          title: z.string().trim().min(1).max(512).optional(),
          description: z.string().max(65_536).optional(),
          stateId: z.string().trim().min(1).max(128).optional(),
          state: z.string().trim().min(1).max(MAX_NAME_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          const sid = chats.ofCall(p.sessionId);
          const updated = await service.updateIssue(p);
          const summary = `${updated.identifier} [${updated.state}] ${updated.title} ${updated.url}`.trim();
          recordRead(sid, `linear:issue:${updated.id || p.id}`, summary);
          return updated;
        },
      });
      ctx.registerTool?.({
        name: 'linear_teams',
        isRepeatable: true,
        description: 'List the teams at Linear, each with its key.',
        riskClass: 'network',
        inputSchema: z.object({}),
        activityLabel: () => 'Reading the teams at Linear',
        execute: async (_, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const teams = await service.listTeams();
          const output = teams.map((team) => `- ${teamLine(team)}`).join('\n') || '(no teams)';
          recordRead(chat.sessionId, 'linear:teams', output);
          return { output, detail: teams.length === 1 ? '1 team' : `${teams.length} teams` };
        },
      });
      ctx.registerTool?.({
        name: 'linear_issues',
        isRepeatable: true,
        description: 'List or search Linear issues, limit (default 25) at a time. teamKey is the key or the name of a team. With words, only the issues that have all of them in their title or description. With issue, that one whole instead: its description and what its status can be.',
        riskClass: 'network',
        inputSchema: z.object({
          issue: z.string().trim().min(1).max(128).optional().describe('Its number, such as ENG-12'),
          teamKey: z.string().max(MAX_NAME_CHARS).optional(),
          words: z.string().max(MAX_WORDS_CHARS).optional(),
          limit: z.number().int().min(1).max(50).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: () => 'Querying Linear issues',
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { issue?: string; teamKey?: string; words?: string; limit?: number; cursor?: string };
          if (p.issue) {
            const issue = await service.until(toolCtx.signal).readIssue(p.issue);
            const output = wholeIssue(issue);
            recordRead(chat.sessionId, `linear:issue:${issue.id}`, output);
            return { output, detail: issue.identifier };
          }
          const page = await service.until(toolCtx.signal).pageOfIssues({ ...p, limit: p.limit ?? 25 });
          const issues = page.items;
          const output = (issues.map((x) => `- ${x.identifier} [${x.state}]: ${x.title}`).join('\n') || '(no issues)') + sayMorePages(page);
          recordRead(chat.sessionId, `linear:${p.teamKey?.trim() || 'all'}`, output);
          return { output, detail: `${issues.length} issues` };
        },
      });
      ctx.registerTool?.({
        name: 'linear_issue_change',
        description: 'Change the title, the description or the status of an issue at Linear. A description takes the place of the whole old one, so read that first: linear_issues with issue.',
        riskClass: 'network',
        inputSchema: z.object({
          issue: z.string().trim().min(1).max(128).describe('Its number, such as ENG-12'),
          title: z.string().trim().min(1).max(512).optional(),
          description: z.string().max(65_536).optional().describe('In Markdown'),
          status: z.string().trim().min(1).max(MAX_NAME_CHARS).optional().describe('The name of it, such as Done'),
        }),
        activityLabel: (i) => `Changing ${(i as { issue: string }).issue} at Linear`,
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const { issue: id, title, description, status: state } = i as { issue: string; title?: string; description?: string; status?: string };
          if ([title, description, state].every((one) => one === undefined)) {
            return { output: 'Say what to change: the title, the description or the status.', isError: true };
          }
          const changed = await service.until(toolCtx.signal).updateIssue({ id, title, description, state });
          const output = `Changed ${changed.identifier} [${changed.state}]: ${changed.title}\n${changed.url}`;
          recordRead(chat.sessionId, `linear:issue:${changed.id}`, output);
          return { output, detail: changed.identifier };
        },
      });
    },
  });
}
