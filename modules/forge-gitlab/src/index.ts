import { z } from 'zod';
import {
  BranchNotThereError,
  cantBe,
  cantBeRead,
  chatsOf,
  defineModule,
  type EnteredKeys,
  firstChars,
  type GoodVibesModule,
  hasLineBreak,
  isNotReadable,
  type ListPage,
  nameRepository,
  notEncrypted,
  readListPage,
  RefusedError,
  type RepositoryFinder,
  sayMorePages,
  serviceMoved,
  signInFor,
  SignInNeededError,
} from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import {
  askerAt,
  assertSafeServiceBaseUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  MAX_LIST_CURSOR_CHARS,
  MAX_LIST_PAGE_BYTES,
  nextPageQuery,
  pageQuery,
  readNeededJson,
  requestFromService,
  resolveSafeServiceDestination,
  serviceRefusal,
  whyServiceFailed,
  type DnsLookupFn,
  type FailedJobMeans,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { isRetriedByItself, type GitLabFailedJob } from './job-retries.ts';

export interface GitLabMergeRequest {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
}

export interface GitLabPipelineCheck {
  readonly id: number;
  readonly status: string;
  readonly ref: string;
  readonly webUrl: string;
  readonly sha?: string | undefined;
  readonly createdAt?: string | undefined;
  readonly updatedAt?: string | undefined;
}

/** A pipeline of a branch, or with `mergeRequest` one of that merge request. */
export interface GitLabWatchedPipeline extends GitLabPipelineCheck {
  readonly mergeRequest?: number | undefined;
  /** The commit it decides on. A pipeline of a merge request may have run for the result of merging that one. */
  readonly commit?: string | undefined;
  /** When it failed. It is another time when it was started again and has failed again. */
  readonly failedAt?: string | undefined;
  /** The number of the first pipeline, for one that it or one of those has started. */
  readonly startedBy?: number | undefined;
  /** Its branch has been deleted, and nothing of it runs any more. */
  readonly isLeftOver?: true | undefined;
}

/** A pipeline as it is shown for a branch. */
export interface GitLabCheck {
  readonly id: number;
  readonly status: string;
  readonly webUrl: string;
  /** What it ran for when that isn't the branch itself: a merge request such as `!7`, or a tag. */
  readonly of?: string | undefined;
}

export interface GitLabIssue {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

type GitLabMergeRequestState = 'opened' | 'closed' | 'merged' | 'all';
type GitLabIssueState = 'opened' | 'closed' | 'all';

export type GitLabFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const PROJECT_PATH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const GITLAB_MR_STATES: ReadonlySet<string> = new Set(['opened', 'closed', 'merged', 'all']);
const GITLAB_ISSUE_STATES: ReadonlySet<string> = new Set(['opened', 'closed', 'all']);
const MAX_GL_RESPONSE_BYTES = 2 * 1024 * 1024;
const UNRESOLVED_URL_REF_RE = /(?:^|[\s=,;:'"])(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function rowsOf(list: unknown): Record<string, unknown>[] {
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

function pipelineOf(row: Record<string, unknown>): GitLabPipelineCheck {
  return {
    id: Number(row['id'] ?? 0),
    status: String(row['status'] ?? ''),
    ref: String(row['ref'] ?? ''),
    webUrl: String(row['web_url'] ?? ''),
    ...(typeof row['sha'] === 'string' ? { sha: row['sha'] } : {}),
    ...(typeof row['created_at'] === 'string' ? { createdAt: row['created_at'] } : {}),
    ...(typeof row['updated_at'] === 'string' ? { updatedAt: row['updated_at'] } : {}),
  };
}

function issueOf(row: Record<string, unknown>): GitLabIssue {
  return {
    iid: Number(row['iid'] ?? 0),
    title: String(row['title'] ?? ''),
    state: String(row['state'] ?? ''),
    webUrl: String(row['web_url'] ?? ''),
  };
}

function newestOf<T extends { readonly id: number }>(pipelines: readonly T[]): T | undefined {
  return pipelines.reduce<T | undefined>((newest, one) => (newest && newest.id >= one.id ? newest : one), undefined);
}

/** What the pipelines of a merge request run on: its branch, the result of merging it, and its place in a merge train. */
const MERGE_REQUEST_REFS = ['head', 'merge', 'train'] as const;

/** The number of the merge request that a ref like `refs/merge-requests/7/head` is of. */
export function mergeRequestOfRef(ref: string): number | undefined {
  const number = /^refs\/merge-requests\/(\d+)\//.exec(ref)?.[1];
  return number === undefined ? undefined : Number(number);
}

/** The merge request comes from a branch of the same project, not from a fork. */
function isOwnBranch(request: Record<string, unknown>): boolean {
  return request['source_project_id'] === request['target_project_id'];
}

function validateProjectPath(raw: string): string {
  const path = raw.trim().replace(/^\/+|\/+$/g, '');
  if (path.length > 256 || !PROJECT_PATH_RE.test(path) || path.split('/').some((seg) => seg === '.' || seg === '..')) {
    throw new Error(cantBe(raw, 'path of the project', 'GitLab'));
  }
  return encodeURIComponent(path);
}

function validateGitLabBaseUrl(raw: string): string {
  if (/[\r\n\0]/.test(raw)) {
    throw new SignInNeededError(hasLineBreak('GITLAB_API_BASE'));
  }
  if (UNRESOLVED_URL_REF_RE.test(raw.trim())) {
    throw new SignInNeededError(cantBeRead('GITLAB_API_BASE'));
  }
  const safe = assertSafeServiceBaseUrl(raw, 'the address of GitLab');
  const parsed = new URL(safe);
  if (parsed.protocol === 'http:') {
    const host = parsed.hostname;
    const isIpLiteral = /^[\d.]+$/.test(host) || host.includes(':');
    if (isIpLiteral && (!isRestrictedHost(host) || isCloudMetadataHost(host))) {
      throw new SignInNeededError(notEncrypted('GITLAB_TOKEN', host));
    }
  }
  return safe;
}

export interface GitLabForgeServiceOptions {
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly vaultSecretResolver?: ((key: string) => string | undefined) | undefined;
  readonly hasVaultKey?: ((key: string) => boolean) | undefined;
  readonly outsideKey?: EnteredKeys['outsideKey'];
  readonly stop?: AbortSignal | undefined;
}

const MAX_KNOWN_ENDS = 500;
const MAX_KNOWN_CONFIGURATIONS = 20;
/** GitLab lets a pipeline start others, and those once more. */
const MAX_STARTED_DEPTH = 2;
/** Nothing happens in a pipeline like this until somebody presses something. */
const RUNS_NO_MORE: ReadonlySet<string> = new Set(['success', 'failed', 'canceled', 'skipped', 'manual']);

export class GitLabForgeService {
  private readonly pipelineEnds = new Map<string, string>();
  private readonly configurations = new Map<string, string>();

  constructor(
    private readonly fetchImpl: GitLabFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    private readonly options?: GitLabForgeServiceOptions,
  ) {}

  /** The same service for one call, whose requests end with `stop`. Both remember the same pipelines. */
  until(stop: AbortSignal | undefined): GitLabForgeService {
    return stop ? Object.create(this, { options: { value: { ...this.options, stop } } }) : this;
  }

  private async resolveDestination(rawBase: string): Promise<ResolvedDestination> {
    const safeBase = validateGitLabBaseUrl(rawBase);
    if (this.fetchImpl === fetch || this.options?.dnsLookupFn) {
      return resolveSafeServiceDestination(safeBase, 'the address of GitLab', {
        ...(this.options?.dnsLookupFn ? { dnsLookupFn: this.options.dnsLookupFn } : {}),
        signal: this.options?.stop,
      });
    }
    return { url: new URL(safeBase), addresses: [] };
  }

  private signIn(): ReturnType<typeof signInFor> {
    return signInFor('GITLAB_TOKEN', {
      env: this.env,
      saved: this.options?.vaultSecretResolver,
      isSaved: this.options?.hasVaultKey,
      outsideKey: this.options?.outsideKey,
    });
  }

  asker(): string {
    const { token, address } = this.signIn();
    return askerAt(address, token);
  }

  /** `readPage` picks what is needed out of a page of a list. */
  private async request<T>(
    path: string,
    init?: { readonly method?: string; readonly body?: unknown },
    readPage?: (json: unknown, headers: Headers) => T,
  ): Promise<T> {
    const { token, address } = this.signIn();
    try {
      const dest = await this.resolveDestination(address);
      if (dest.url.protocol === 'http:') {
        const isPrivateTarget = dest.addresses.length > 0
          ? dest.addresses.every((addr) => isRestrictedHost(addr) && !isCloudMetadataHost(addr))
          : isRestrictedHost(dest.url.hostname) && !isCloudMetadataHost(dest.url.hostname);
        if (!isPrivateTarget) {
          throw new SignInNeededError(notEncrypted('GITLAB_TOKEN', dest.url.hostname));
        }
      }
      // Entered as in a browser, the address is without the part for programs.
      const folder = dest.url.pathname.replace(/\/$/, '');
      const baseUrl = `${dest.url.origin}${/\/api\/v\d+$/.test(folder) ? folder : `${folder}/api/v4`}`;
      const targetUrl = new URL(`${baseUrl}${path}`);
      const headers: Record<string, string> = {
        'private-token': token,
        'content-type': 'application/json',
      };
      const resp = await requestFromService('GitLab', targetUrl, {
        method: init?.method ?? 'GET',
        headers,
        body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
        addresses: dest.addresses,
        fetchImpl: this.fetchImpl,
        stop: this.options?.stop,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(serviceMoved('GitLab', resp.status));
      }
      if (!resp.ok) throw await serviceRefusal('GitLab', resp, (said) => redactKnownValues(said, [token]));
      const json = await readNeededJson(resp, readPage ? MAX_LIST_PAGE_BYTES : MAX_GL_RESPONSE_BYTES, 'GitLab');
      return readPage ? readPage(json, resp.headers) : json as T;
    } catch (err) {
      if (err instanceof RefusedError) throw err;
      throw new Error(redactKnownValues(whyServiceFailed(err, init?.method === 'POST'), [token]));
    }
  }

  async listMergeRequests(projectPath: string, state: GitLabMergeRequestState = 'opened'): Promise<GitLabMergeRequest[]> {
    return [...(await this.pageOfMergeRequests(projectPath, state)).items];
  }

  /** One page of the merge requests, or without a cursor all of them. */
  async pageOfMergeRequests(projectPath: string, state: GitLabMergeRequestState = 'opened', cursor?: string): Promise<ListPage<GitLabMergeRequest>> {
    const encoded = validateProjectPath(projectPath);
    if (typeof state !== 'string' || !GITLAB_MR_STATES.has(state)) {
      throw new Error(`Invalid GitLab merge request state: "${String(state)}"`);
    }
    return this.pageOfList(`/projects/${encoded}/merge_requests`, { state, per_page: '100' }, cursor, (r) => ({
      iid: Number(r['iid'] ?? 0),
      title: String(r['title'] ?? ''),
      state: String(r['state'] ?? ''),
      webUrl: String(r['web_url'] ?? ''),
      sourceBranch: String(r['source_branch'] ?? ''),
      targetBranch: String(r['target_branch'] ?? ''),
    }), ({ iid }) => iid);
  }

  private async pageOfList<T>(
    path: string,
    query: Readonly<Record<string, string>>,
    cursor: string | undefined,
    read: (row: Record<string, unknown>) => T,
    idOf: (item: T) => string | number,
  ): Promise<ListPage<T>> {
    return readListPage(cursor, (page) => this.request(`${path}?${pageQuery(query, page)}`, {}, (rows, headers) => {
      const nextPage = headers.get('x-next-page');
      return {
        items: rowsOf(rows).map(read),
        nextCursor: nextPageQuery(headers) ?? (nextPage ? pageQuery({ page: nextPage }, '') : undefined),
      };
    }), idOf);
  }

  private async everyRow(path: string, query: Readonly<Record<string, string>> = {}): Promise<readonly Record<string, unknown>[]> {
    const idOf = (row: Record<string, unknown>): string | number => (typeof row['id'] === 'number' ? row['id'] : JSON.stringify(row));
    return (await this.pageOfList(path, { ...query, per_page: '100' }, undefined, (row) => row, idOf)).items;
  }

  async createMergeRequest(input: {
    readonly projectPath: string;
    readonly sourceBranch: string;
    readonly targetBranch: string;
    readonly title: string;
    readonly description?: string | undefined;
  }): Promise<GitLabMergeRequest> {
    const encoded = validateProjectPath(input.projectPath);
    const raw = await this.request<unknown>(`/projects/${encoded}/merge_requests`, {
      method: 'POST',
      body: {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    const r = isRecord(raw) ? raw : {};
    return {
      iid: Number(r['iid'] ?? 0),
      title: String(r['title'] ?? input.title),
      state: String(r['state'] ?? 'opened'),
      webUrl: String(r['web_url'] ?? ''),
      sourceBranch: String(r['source_branch'] ?? input.sourceBranch),
      targetBranch: String(r['target_branch'] ?? input.targetBranch),
    };
  }

  /** The branch that changes go into unless another one is named. Undefined when nothing was pushed yet. */
  async mainBranch(projectPath: string): Promise<string | undefined> {
    const project = await this.request<unknown>(`/projects/${validateProjectPath(projectPath)}`);
    return (isRecord(project) && typeof project['default_branch'] === 'string' && project['default_branch']) || undefined;
  }

  /**
   * What to show of a branch, or of the main one when none is named: the pipelines that decide on it. When none does on
   * the main branch, it is the newest one of the project, such as that of a tag.
   */
  async checksOf(projectPath: string, branch?: string): Promise<readonly GitLabCheck[]> {
    const ref = branch ?? await this.mainBranch(projectPath);
    const deciding = ref === undefined ? [] : await this.decidingPipelines(projectPath, { ref });
    const newest = branch === undefined && deciding.length === 0 ? await this.newestPipeline(projectPath) : undefined;
    return (newest ? [newest] : deciding).map(({ id, status, webUrl, ref: ranFor, mergeRequest = mergeRequestOfRef(ranFor) }) => ({
      id, status, webUrl, of: mergeRequest !== undefined ? `!${mergeRequest}` : ranFor === ref ? undefined : ranFor,
    }));
  }

  /** The newest pipeline of a branch or tag, or of a merge request, whatever commit it ran for. Or of all. */
  async newestPipeline(projectPath: string, of?: { readonly ref: string } | { readonly mergeRequest: number }): Promise<GitLabWatchedPipeline | undefined> {
    const newestOfRef = async (ref: string | undefined): Promise<GitLabPipelineCheck[]> => {
      const query = new URLSearchParams({ ...(ref === undefined ? {} : { ref }), per_page: '1', order_by: 'id', sort: 'desc' });
      return rowsOf(await this.request<unknown>(`/projects/${validateProjectPath(projectPath)}/pipelines?${query}`)).map(pipelineOf);
    };
    if (!of || 'ref' in of) return newestOf(await newestOfRef(of?.ref));
    const found = await Promise.all(MERGE_REQUEST_REFS.map((name) => newestOfRef(`refs/merge-requests/${of.mergeRequest}/${name}`)));
    const newest = newestOf(found.flat());
    return newest && { ...newest, mergeRequest: of.mergeRequest };
  }

  /**
   * The pipelines that decide on a branch: the newest of the branch itself and of each open merge request from it, as
   * far as they ran for its latest commit, and what these have started. The same for a merge request. Without one for
   * that commit there are none yet. Of a branch that has been deleted, the last ones are all there is to go by.
   */
  async decidingPipelines(projectPath: string, of: { readonly ref: string; readonly mergeRequest?: number | undefined }): Promise<GitLabWatchedPipeline[]> {
    const { pipelines: first, goneBranch } = await this.pipelinesFor(projectPath, of);
    if (goneBranch !== undefined && first.length === 0) throw new BranchNotThereError('GitLab', goneBranch);
    const started = await Promise.all(first.map(async ({ id: startedBy, mergeRequest, ...pipeline }) => {
      const commit = pipeline.commit ?? pipeline.sha;
      const own = await this.pipelinesStartedBy(projectPath, { ...pipeline, id: startedBy });
      return own.map((one): GitLabWatchedPipeline => ({ ...one, commit, mergeRequest, startedBy }));
    }));
    return Promise.all([...first, ...started.flat()].map(async (pipeline) => ({
      ...pipeline,
      commit: pipeline.commit ?? pipeline.sha,
      failedAt: ['failed', 'canceled'].includes(pipeline.status) ? await this.endOf(projectPath, pipeline) : undefined,
      ...(goneBranch !== undefined && RUNS_NO_MORE.has(pipeline.status) ? { isLeftOver: true as const } : {}),
    })));
  }

  /**
   * The pipelines that one has started in the same project, except those that may fail. Its own result says nothing
   * about them, unless its configuration asks for that.
   */
  private async pipelinesStartedBy(projectPath: string, pipeline: GitLabPipelineCheck, depth = 1): Promise<GitLabPipelineCheck[]> {
    const rows = await this.unlessMissing(() => this.everyRow(`/projects/${validateProjectPath(projectPath)}/pipelines/${pipeline.id}/bridges`)) ?? [];
    const pages = pipeline.webUrl.replace(/\d+$/, '');
    const started = rows
      .flatMap((row) => (row['allow_failure'] !== true && isRecord(row['downstream_pipeline']) ? [pipelineOf(row['downstream_pipeline'])] : []))
      .filter(({ ref, webUrl }) => ref === pipeline.ref && webUrl.startsWith(pages));
    if (depth === MAX_STARTED_DEPTH) return started;
    const further = await Promise.all(started.map((one) => this.pipelinesStartedBy(projectPath, one, depth + 1)));
    return [...started, ...further.flat()];
  }

  /** When a pipeline has ended, which lists leave out. */
  private async endOf(projectPath: string, { id, updatedAt }: GitLabPipelineCheck): Promise<string | undefined> {
    const key = `${projectPath} ${id} ${updatedAt}`;
    const known = this.pipelineEnds.get(key);
    if (known !== undefined) return known;
    const pipeline = await this.unlessMissing(() => this.request<unknown>(`/projects/${validateProjectPath(projectPath)}/pipelines/${id}`));
    const end = isRecord(pipeline) && typeof pipeline['finished_at'] === 'string' ? pipeline['finished_at'] : undefined;
    const [oldest] = this.pipelineEnds.keys();
    if (oldest !== undefined && this.pipelineEnds.size >= MAX_KNOWN_ENDS) this.pipelineEnds.delete(oldest);
    if (end !== undefined && updatedAt !== undefined) this.pipelineEnds.set(key, end);
    return end;
  }

  /**
   * What a failed job means: GitLab starts it again by itself as often as the configuration of the commit says. Where
   * that does not tell, the end of the pipeline does.
   */
  async meaningOfFailedJob(projectPath: string, commit: string, job: GitLabFailedJob): Promise<FailedJobMeans> {
    const configuration = await this.configurationOf(projectPath, commit);
    return configuration !== undefined && isRetriedByItself(configuration, job) === false ? 'failure' : 'open';
  }

  /** The CI configuration of a commit with its includes resolved, which never changes. */
  private async configurationOf(projectPath: string, commit: string): Promise<string | undefined> {
    const key = `${projectPath} ${commit}`;
    const known = this.configurations.get(key);
    if (known !== undefined) return known;
    const lint = await this.unlessMissing(() => this.request<unknown>(
      `/projects/${validateProjectPath(projectPath)}/ci/lint?content_ref=${encodeURIComponent(commit)}`));
    const merged = isRecord(lint) && typeof lint['merged_yaml'] === 'string' ? lint['merged_yaml'] : undefined;
    const [oldest] = this.configurations.keys();
    if (oldest !== undefined && this.configurations.size >= MAX_KNOWN_CONFIGURATIONS) this.configurations.delete(oldest);
    if (merged !== undefined) this.configurations.set(key, merged);
    return merged;
  }

  private async pipelinesFor(
    projectPath: string,
    of: { readonly ref: string; readonly mergeRequest?: number | undefined },
  ): Promise<{ readonly pipelines: readonly GitLabWatchedPipeline[]; readonly goneBranch?: string | undefined }> {
    const project = `/projects/${validateProjectPath(projectPath)}`;
    if (of.mergeRequest !== undefined) {
      const request = await this.unlessMissing(() => this.request<unknown>(`${project}/merge_requests/${of.mergeRequest}`));
      if (isRecord(request)) {
        const branch = String(request['source_branch'] ?? '');
        const isOwn = isOwnBranch(request);
        const [ofBranch, head] = isOwn
          ? await Promise.all([this.newestPipeline(projectPath, { ref: branch }), this.latestCommit(project, branch)])
          : [];
        const pipelines = await this.pipelinesOfRequest(project, request, ofBranch, head);
        return { pipelines, goneBranch: isOwn && head === undefined && await this.showsCommits(project) ? branch : undefined };
      }
      // One from a fork is listed in the other project, while its pipelines are here
      const newest = await this.newestPipeline(projectPath, { mergeRequest: of.mergeRequest });
      return { pipelines: newest ? [newest] : [] };
    }
    const [requests, ofBranch, head] = await Promise.all([
      this.unlessMissing(() => this.everyRow(`${project}/merge_requests`, { state: 'opened', source_branch: of.ref })),
      this.newestPipeline(projectPath, of),
      this.latestCommit(project, of.ref),
    ]);
    const goneBranch = head === undefined && await this.showsCommits(project) ? of.ref : undefined;
    const own = (requests ?? []).filter(isOwnBranch);
    if (own.length > 0) {
      const found = await Promise.all(own.map((request) => this.pipelinesOfRequest(project, request, ofBranch, head)));
      return { pipelines: [...new Map(found.flat().map((pipeline) => [pipeline.id, pipeline])).values()], goneBranch };
    }
    if (head === undefined) return { pipelines: ofBranch ? [ofBranch] : [], goneBranch };
    const elsewhere = await this.pipelinesOfRequestsElsewhere(project, head);
    return { pipelines: [...(ofBranch?.sha === head ? [ofBranch] : []), ...elsewhere] };
  }

  /** GitLab says the same of a branch that is not there and of commits that the token may not read. */
  private async showsCommits(project: string): Promise<boolean> {
    return (await this.unlessMissing(() => this.request<unknown>(`${project}/repository/commits?per_page=1`))) !== undefined;
  }

  /** The commit a branch of this project is at. */
  newestCommit(projectPath: string, ref: string): Promise<string | undefined> {
    return this.latestCommit(`/projects/${validateProjectPath(projectPath)}`, ref);
  }

  /** The commit a branch or tag is at. */
  private async latestCommit(project: string, ref: string): Promise<string | undefined> {
    const commit = await this.unlessMissing(() => this.request<unknown>(`${project}/repository/commits/${encodeURIComponent(ref)}`));
    return isRecord(commit) && typeof commit['id'] === 'string' ? commit['id'] : undefined;
  }

  /** `latest` is the commit its branch is at: after a push the merge request itself still names the one before for a while. */
  private async pipelinesOfRequest(
    project: string,
    request: Record<string, unknown>,
    newestOfBranch?: GitLabWatchedPipeline,
    latest?: string,
  ): Promise<GitLabWatchedPipeline[]> {
    const mergeRequest = Number(request['iid']);
    const url = `${project}/merge_requests/${mergeRequest}`;
    const head = latest ?? String(request['sha'] ?? '');
    const branch = String(request['source_branch'] ?? '');
    const rows = rowsOf(await this.request<unknown>(`${url}/pipelines?per_page=100`));
    const pipelines = rows.map(pipelineOf);
    const ofBranch = isOwnBranch(request)
      ? newestOfBranch
      : newestOf(pipelines.filter((pipeline) => pipeline.ref === branch));
    const ofRequest = newestOf(pipelines.filter((pipeline) => mergeRequestOfRef(pipeline.ref) === mergeRequest));
    const isForHead = async (pipeline: GitLabPipelineCheck): Promise<boolean> => {
      if (pipeline.sha === head) return true;
      // It ran for the result of merging, a commit of its own. The merge request has a version for every push.
      if (pipeline.ref.endsWith('/head')) return false;
      const versions = rowsOf(await this.request<unknown>(`${url}/versions?per_page=100`))
        .sort((a, b) => Number(b['id'] ?? 0) - Number(a['id'] ?? 0));
      const pushed = versions.findIndex((version) => version['head_commit_sha'] !== head);
      const first = versions[pushed === -1 ? versions.length - 1 : pushed - 1];
      return first !== undefined && !(Date.parse(pipeline.createdAt ?? '') < Date.parse(String(first['created_at'] ?? '')));
    };
    return [
      ...(ofBranch?.sha === head ? [ofBranch] : []),
      ...(ofRequest && await isForHead(ofRequest) ? [{ ...ofRequest, mergeRequest, commit: head }] : []),
    ];
  }

  /** From a fork a merge request belongs to the other project, while its pipelines run in this one. */
  private async pipelinesOfRequestsElsewhere(project: string, commit: string): Promise<GitLabWatchedPipeline[]> {
    const rows = await this.everyRow(`${project}/pipelines`, { sha: commit, source: 'merge_request_event', order_by: 'id', sort: 'desc' });
    const newest = new Map<number, GitLabPipelineCheck>();
    for (const pipeline of rows.map(pipelineOf)) {
      const mergeRequest = mergeRequestOfRef(pipeline.ref);
      if (mergeRequest !== undefined && pipeline.id > (newest.get(mergeRequest)?.id ?? 0)) newest.set(mergeRequest, pipeline);
    }
    const found = await Promise.all([...newest].map(async ([mergeRequest, pipeline]) =>
      (await this.unlessMissing(() => this.request<unknown>(`${project}/merge_requests/${mergeRequest}`))) ? [] : [{ ...pipeline, mergeRequest }]));
    return found.flat();
  }

  /** Nothing where it is not there, or the token may not read it. */
  private async unlessMissing<T>(read: () => Promise<T>): Promise<T | undefined> {
    try {
      return await read();
    } catch (err) {
      if (isNotReadable(err)) return undefined;
      throw err;
    }
  }

  async listIssues(projectPath: string, state: GitLabIssueState = 'opened'): Promise<GitLabIssue[]> {
    return [...(await this.pageOfIssues(projectPath, state)).items];
  }

  /** One page of the issues, or without a cursor all of them. */
  async pageOfIssues(projectPath: string, state: GitLabIssueState = 'opened', cursor?: string): Promise<ListPage<GitLabIssue>> {
    const encoded = validateProjectPath(projectPath);
    if (typeof state !== 'string' || !GITLAB_ISSUE_STATES.has(state)) {
      throw new Error(`Invalid GitLab issue state: "${String(state)}"`);
    }
    // Counting pages ends at 50,000 issues. Since 18.3 GitLab goes on from the last issue instead; older ones count.
    const query = { state, per_page: '100', pagination: 'keyset', order_by: 'created_at', sort: 'desc' };
    return this.pageOfList(`/projects/${encoded}/issues`, query, cursor, issueOf, ({ iid }) => iid);
  }

  async createIssue(input: { readonly projectPath: string; readonly title: string; readonly description?: string | undefined }): Promise<GitLabIssue> {
    const made = await this.request<unknown>(`/projects/${validateProjectPath(input.projectPath)}/issues`, {
      method: 'POST',
      body: { title: input.title, ...(input.description !== undefined ? { description: input.description } : {}) },
    });
    return issueOf(isRecord(made) ? made : {});
  }
}

export interface GitLabModuleOptions {
  readonly exposure?: {
    record(sessionId: string, surface: string, origin: string): void;
  } | undefined;
  readonly taintLedger?: { recordRead(sessionId: string, surface: string, origin: string, text: string): unknown } | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
  readonly findRepository?: RepositoryFinder | undefined;
}

export function createGitLabForgeModule(
  service = new GitLabForgeService(),
  options?: GitLabModuleOptions,
): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'forge-gitlab',
      name: 'GitLab Forge',
      version: '4.7.2',
      kind: 'forge',
      description: 'GitLab merge requests, pipeline status checks, and issues via GitLab REST API v4',
      capabilities: ['gitlab.mrs.list', 'gitlab.mrs.create', 'gitlab.mainBranch.get', 'gitlab.checks.get', 'gitlab.issues.list', 'gitlab.issues.create'],
    },
    setup(ctx) {
      const chats = chatsOf(options, 'your GitLab account');
      const recordRead = (sessionId: string | undefined, origin: string, text: string): void => {
        const sid = sessionId?.trim();
        if (!sid || !text) return;
        if (options?.isKnownSession?.(sid) === false) return;
        options?.exposure?.record(sid, 'gitlab', origin);
        options?.taintLedger?.recordRead(sid, 'gitlab', origin, text);
      };
      ctx.registerRpc({
        method: 'gitlab.mrs.list',
        riskClass: 'network',
        description: 'List GitLab merge requests: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256),
          state: z.enum(['opened', 'closed', 'merged', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: mergeRequests, nextCursor } = await service.until(call?.signal).pageOfMergeRequests(p.projectPath, p.state ?? 'opened', p.cursor);
          if (mergeRequests.length > 0) {
            const summary = mergeRequests
              .map((m) => `!${m.iid} [${m.state}] ${m.title} (${m.sourceBranch}->${m.targetBranch}) ${m.webUrl}`)
              .join('\n');
            recordRead(sid, `gitlab:${p.projectPath.trim()}`, summary);
          }
          return { mergeRequests, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'gitlab.mrs.create',
        riskClass: 'network',
        description: 'Create a GitLab merge request',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256),
          sourceBranch: z.string().trim().min(1).max(256),
          targetBranch: z.string().trim().min(1).max(256),
          title: z.string().trim().min(1).max(512),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createMergeRequest(p);
        },
      });
      ctx.registerRpc({
        method: 'gitlab.mainBranch.get',
        riskClass: 'network',
        description: 'Read which branch of a GitLab project changes go into unless another one is named',
        inputSchema: z.object({ projectPath: z.string().min(3).max(256) }),
        handler: async (p, call) => {
          chats.ofCall();
          return { mainBranch: await service.until(call?.signal).mainBranch(p.projectPath) };
        },
      });
      ctx.registerRpc({
        method: 'gitlab.checks.get',
        riskClass: 'network',
        description: 'Read the pipelines that decide on a branch of a GitLab project and on its merge request; without ref on its main branch',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256),
          ref: z.string().trim().min(1).max(256).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const checks = await service.until(call?.signal).checksOf(p.projectPath, p.ref);
          if (checks.length > 0) {
            const summary = checks.map((one) => `#${one.id} [${one.status}] ${one.of ?? ''} ${one.webUrl}`).join('\n');
            recordRead(sid, `gitlab:pipelines:${p.projectPath.trim()}`, summary);
          }
          return { checks };
        },
      });
      ctx.registerRpc({
        method: 'gitlab.issues.list',
        riskClass: 'network',
        description: 'List GitLab project issues: all of them, or page by page with cursor (empty for the first page, then nextCursor)',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256),
          state: z.enum(['opened', 'closed', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p, call) => {
          const sid = chats.ofCall(p.sessionId);
          const { items: issues, nextCursor } = await service.until(call?.signal).pageOfIssues(p.projectPath, p.state ?? 'opened', p.cursor);
          if (issues.length > 0) {
            const summary = issues
              .map((iss) => `#${iss.iid} [${iss.state}] ${iss.title} ${iss.webUrl}`)
              .join('\n');
            recordRead(sid, `gitlab:issues:${p.projectPath.trim()}`, summary);
          }
          return { issues, nextCursor };
        },
      });
      ctx.registerRpc({
        method: 'gitlab.issues.create',
        riskClass: 'network',
        description: 'Create an issue in a GitLab project',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256),
          title: z.string().trim().min(1).max(512),
          description: z.string().max(65_536).optional(),
          sessionId: z.string().trim().min(1).max(256).optional(),
        }),
        handler: async (p) => {
          chats.ofCall(p.sessionId);
          return service.createIssue(p);
        },
      });
      ctx.registerTool?.({
        name: 'gitlab_mrs',
        isRepeatable: true,
        description: 'List GitLab merge requests, 100 at a time: of the project you work in, or of another one with projectPath (group/repo).',
        riskClass: 'network',
        inputSchema: z.object({
          projectPath: z.string().min(3).max(256).optional(),
          state: z.enum(['opened', 'closed', 'merged', 'all']).optional(),
          cursor: z.string().max(MAX_LIST_CURSOR_CHARS).optional(),
        }),
        activityLabel: (i) => {
          const { projectPath } = i as { readonly projectPath?: string };
          return firstChars(`Listing GitLab MRs${projectPath ? ` (${projectPath})` : ''}`, 120);
        },
        execute: async (i, toolCtx) => {
          const chat = chats.ofTool(toolCtx.sessionId);
          if (chat.refusal !== undefined) return { output: chat.refusal, isError: true };
          const p = i as { projectPath?: string; state?: GitLabMergeRequestState; cursor?: string };
          const { projectPath } = await nameRepository('gitlab', p, ['projectPath'], toolCtx.cwd, options?.findRepository);
          const page = await service.until(toolCtx.signal).pageOfMergeRequests(projectPath, p.state ?? 'opened', p.cursor ?? '');
          const mrs = page.items;
          const output = (mrs.map((m) => `- !${m.iid} [${m.state}] ${m.title}`).join('\n') || '(no MRs)') + sayMorePages(page);
          recordRead(chat.sessionId, `gitlab:${projectPath.trim()}`, output);
          return { output, detail: `${mrs.length} MRs` };
        },
      });
    },
  });
}
