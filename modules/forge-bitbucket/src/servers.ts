import { queryOfLink } from '@goodvibes/sandbox';

export interface BitbucketPullRequest {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly author: string;
}

export interface NewBitbucketPullRequest {
  readonly workspace: string;
  readonly repoSlug: string;
  readonly title: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly description?: string | undefined;
}

export type BitbucketPullRequestState = 'OPEN' | 'MERGED' | 'DECLINED' | 'SUPERSEDED' | 'ALL';

export type BitbucketCheckState = 'success' | 'failure' | 'in_progress' | 'cancelled' | 'neutral';

export type Row = Readonly<Record<string, unknown>>;
export type Query = Readonly<Record<string, string | readonly string[]>>;

/** What bitbucket.org and a Bitbucket on a server of one's own (Data Center) are asked differently, and answer. */
export interface BitbucketKind {
  /** `workspace` is the key of the project at a server of one's own, or `~name` for what belongs to a user. */
  readonly repository: (workspace: string, repoSlug: string) => string;
  /** Below the repository. */
  readonly pullRequests: string;
  /** Undefined where no pull request can have this state. */
  readonly pullRequestsWith: (state: BitbucketPullRequestState) => Query | undefined;
  readonly readPullRequest: (row: Row) => BitbucketPullRequest;
  readonly newPullRequest: (input: NewBitbucketPullRequest) => unknown;
  /** What the page after this one is asked with. */
  readonly nextPage: (page: Row) => string | undefined;
  /** The newest commit of a branch, below `commits` of the repository. */
  readonly newestCommit: (ref: string | undefined) => Query;
  readonly idOfCommit: string;
  readonly hasIssues: boolean;
  /** Where it says which branch changes go into unless another one is named. */
  readonly mainBranchAt: (repository: string) => string;
  readonly readMainBranch: (answer: Row) => string | undefined;
  /** Without the name of a branch, the commits of all branches come and not those of the main one. */
  readonly hasToNameBranch: boolean;
  readonly checks: (repository: string, commit: string) => { readonly path: string; readonly query: Query };
}

export interface BitbucketServer {
  readonly kind: BitbucketKind;
  /** Where its calls go. */
  readonly base: string;
}

export const isRow = (value: unknown): value is Row => Boolean(value && typeof value === 'object' && !Array.isArray(value));

/** What is at the end of these names, one inside the other. */
function within(row: unknown, ...names: readonly (string | number)[]): unknown {
  return names.reduce<unknown>((at, name) => (at !== null && typeof at === 'object' ? (at as Readonly<Record<string | number, unknown>>)[name] : undefined), row);
}

const textOf = (value: unknown): string => (value === undefined || value === null ? '' : String(value));

const CLOUD: BitbucketKind = {
  repository: (workspace, repoSlug) => `/repositories/${workspace}/${repoSlug}`,
  pullRequests: 'pullrequests',
  // Only the open ones are named unless it is asked for every state.
  pullRequestsWith: (state) => ({ state: state === 'ALL' ? ['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED'] : state, pagelen: '50' }),
  readPullRequest: (row) => ({
    id: Number(row['id'] ?? 0),
    title: textOf(row['title']),
    state: textOf(row['state']),
    webUrl: textOf(within(row, 'links', 'html', 'href')),
    sourceBranch: textOf(within(row, 'source', 'branch', 'name')),
    targetBranch: textOf(within(row, 'destination', 'branch', 'name')),
    author: textOf(within(row, 'author', 'display_name') ?? within(row, 'author', 'nickname')),
  }),
  newPullRequest: ({ title, sourceBranch, targetBranch, description }) => ({
    title,
    source: { branch: { name: sourceBranch } },
    destination: { branch: { name: targetBranch } },
    ...(description !== undefined ? { description } : {}),
  }),
  nextPage: ({ next }) => (typeof next === 'string' ? queryOfLink(next) : undefined),
  newestCommit: (ref) => ({ include: ref ?? [], pagelen: '1' }),
  idOfCommit: 'hash',
  hasIssues: true,
  mainBranchAt: (repository) => repository,
  readMainBranch: (answer) => textOf(within(answer, 'mainbranch', 'name')) || undefined,
  hasToNameBranch: true,
  checks: (repository, commit) => ({ path: `${repository}/commit/${commit}/statuses`, query: { pagelen: '100' } }),
};

const headOf = (branch: string): string => (branch.startsWith('refs/') ? branch : `refs/heads/${branch}`);

const DATA_CENTER: BitbucketKind = {
  repository: (project, repoSlug) => `/rest/api/1.0/projects/${project}/repos/${repoSlug}`,
  pullRequests: 'pull-requests',
  pullRequestsWith: (state) => (state === 'SUPERSEDED' ? undefined : { state, limit: '50' }),
  readPullRequest: (row) => ({
    id: Number(row['id'] ?? 0),
    title: textOf(row['title']),
    state: textOf(row['state']),
    webUrl: textOf(within(row, 'links', 'self', 0, 'href')),
    sourceBranch: textOf(within(row, 'fromRef', 'displayId')),
    targetBranch: textOf(within(row, 'toRef', 'displayId')),
    author: textOf(within(row, 'author', 'user', 'displayName') ?? within(row, 'author', 'user', 'name')),
  }),
  newPullRequest: ({ workspace, repoSlug, title, sourceBranch, targetBranch, description }) => {
    const repository = { slug: repoSlug.trim(), project: { key: workspace.trim() } };
    return {
      title,
      ...(description !== undefined ? { description } : {}),
      fromRef: { id: headOf(sourceBranch), repository },
      toRef: { id: headOf(targetBranch), repository },
    };
  },
  nextPage: ({ isLastPage, nextPageStart }) => (isLastPage === false && typeof nextPageStart === 'number' ? `start=${nextPageStart}` : undefined),
  newestCommit: (ref) => ({ until: ref ?? [], limit: '1' }),
  idOfCommit: 'id',
  hasIssues: false,
  mainBranchAt: (repository) => `${repository}/default-branch`,
  readMainBranch: (answer) => textOf(answer['displayId']) || undefined,
  hasToNameBranch: false,
  // It keeps to the newest 100 of a commit.
  checks: (_, commit) => ({ path: `/rest/build-status/1.0/commits/${commit}`, query: { limit: '100' } }),
};

const BITBUCKET_ORG = 'https://api.bitbucket.org/2.0';

/**
 * Takes an address as it stands in the browser, and the one for programs as well. Behind `/2.0` answers what
 * bitbucket.org answers there, also at another address. Every other server is a Data Center.
 */
export function readBitbucketAddress(address: string): BitbucketServer {
  const { origin, hostname, pathname } = new URL(address);
  if (/^(?:(?:www|api)\.)?bitbucket\.org\.?$/.test(hostname)) return { kind: CLOUD, base: BITBUCKET_ORG };
  const folder = pathname.replace(/\/+$/, '');
  if (folder.endsWith('/2.0')) return { kind: CLOUD, base: `${origin}${folder}` };
  return { kind: DATA_CENTER, base: `${origin}${folder.replace(/\/rest(?:\/.*)?$/, '')}` };
}

const CHECK_STATES: Readonly<Record<string, BitbucketCheckState>> = {
  SUCCESSFUL: 'success', FAILED: 'failure', INPROGRESS: 'in_progress', STOPPED: 'cancelled', CANCELLED: 'cancelled',
};

export interface BitbucketCheck {
  readonly name: string;
  readonly state: BitbucketCheckState;
  readonly url?: string | undefined;
  readonly description?: string | undefined;
}

/** Both kinds name them alike. */
export function readCheck(row: Row): BitbucketCheck {
  const [url, description] = [textOf(row['url']), textOf(row['description'])];
  return {
    name: textOf(row['name']) || textOf(row['key']),
    state: CHECK_STATES[textOf(row['state'])] ?? 'neutral',
    ...(url ? { url } : {}),
    ...(description ? { description } : {}),
  };
}
