/** The services that hold repositories, as the apps show and use them. */
import type { ForgeId, ForgeRepository, RemoteRepository } from '@goodvibes/contracts';
import type { ListPage } from '@goodvibes/contracts/paged-list';
import { checkWords } from './ci-check-text.ts';
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';
import { storeKeys } from './credential-form-save.ts';

/** A pull request, an issue or a work item. */
export interface ForgeItem {
  readonly id: number;
  /** With its number, as the service writes it. */
  readonly name: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

/** Something that has looked at the code of a branch or still does, such as its tests. */
export interface ForgeCheck {
  readonly name: string;
  readonly state: string;
  readonly hasPassed: boolean;
  readonly hasFailed: boolean;
  readonly url?: string | undefined;
}

export interface ForgeList {
  /** As a heading, in the plural. */
  readonly label: string;
  readonly readPage: (call: ProgramRpcCall, repository: string, cursor: string) => Promise<ListPage<ForgeItem>>;
}

export interface NewPullRequest {
  readonly title: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly description?: string | undefined;
}

export interface NewIssue {
  readonly title: string;
  readonly description?: string | undefined;
  /** The name of a type, where there are several. */
  readonly type?: string | undefined;
}

/** What a new issue can be, such as a bug or a task. */
export interface ForgeIssueTypes {
  readonly types: readonly string[];
  /** What it is when none is chosen. */
  readonly preset: string;
}

/** What is made in place of an issue, or an issue itself. */
export interface ForgeIssues {
  readonly noun: 'issue' | 'work item';
  readonly create: (call: ProgramRpcCall, repository: string, issue: NewIssue) => Promise<ForgeItem>;
  /** Only where a new one can be of several types. */
  readonly readTypes?: ((call: ProgramRpcCall, repository: string) => Promise<ForgeIssueTypes>) | undefined;
}

export type Verdict = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';

/** With their names, the harmless one first. */
export const FORGE_VERDICTS: ReadonlyArray<readonly [Verdict, string]> = [
  ['COMMENT', 'Comment'], ['APPROVE', 'Approve'], ['REQUEST_CHANGES', 'Ask for Changes'],
];

export interface Review {
  readonly number: number;
  readonly verdict: Verdict;
  readonly text: string;
}

/** A repository is named here as it is written in one field, with all its parts. */
export interface Forge {
  readonly id: ForgeId;
  readonly name: string;
  readonly moduleId: string;
  /** How a repository is written, such as `owner/name`. */
  readonly example: string;
  /** What it calls a pull request. */
  readonly pullRequest: 'pull request' | 'merge request';
  readonly isRepository: (typed: string) => boolean;
  /** Writes one that a remote of a project leads to. */
  readonly writeRepository: (repository: ForgeRepository) => string;
  readonly lists: readonly ForgeList[];
  /** What has checked a branch, or the newest state of the repository when none is named. */
  readonly readChecks?: ((call: ProgramRpcCall, repository: string, branch: string | undefined) => Promise<readonly ForgeCheck[]>) | undefined;
  /** The branch that changes go into unless another one is named. `main` when the service can't say. */
  readonly readMainBranch: (call: ProgramRpcCall, repository: string) => Promise<string>;
  readonly createPullRequest: (call: ProgramRpcCall, repository: string, pullRequest: NewPullRequest) => Promise<ForgeItem>;
  /** Missing where there are none. They are the second of the lists. */
  readonly issues?: ForgeIssues | undefined;
  readonly sendReview?: ((call: ProgramRpcCall, repository: string, review: Review) => Promise<void>) | undefined;
  readonly signIn: readonly AccessField[];
  /** The field of the sign-in for the address of a server of one's own, as it stands in the browser. */
  readonly serverField: string;
  /** Answers what else there is to know when a key from the environment is used instead. */
  readonly saveSignIn: (call: ProgramRpcCall, typed: Readonly<Record<string, string>>) => Promise<string | undefined>;
}

/** How a forge names a repository, and what it answers. */
interface Described extends Pick<Forge, 'id' | 'name' | 'moduleId' | 'example' | 'pullRequest' | 'signIn' | 'serverField'> {
  /** What its calls name the parts of a repository. With a single one, that takes all of it. */
  readonly parts: readonly string[];
  readonly lists: ReadonlyArray<{
    readonly label: string;
    readonly method: string;
    /** Where the rows are in the answer. */
    readonly rows: string;
    /** Leaves out the parts of the repository that the call doesn't take. */
    readonly parts?: readonly string[] | undefined;
    readonly item: (row: unknown) => ForgeItem;
  }>;
  readonly checks?: {
    readonly method: string;
    readonly rows: string;
    readonly ask: (branch: string | undefined) => Readonly<Record<string, string>>;
    readonly check: (row: unknown) => ForgeCheck;
  } | undefined;
  /** The call that reads the main branch. */
  readonly mainBranch: string;
  readonly newPullRequest: {
    readonly method: string;
    readonly ask: (pullRequest: NewPullRequest) => Readonly<Record<string, unknown>>;
    readonly item: (row: unknown) => ForgeItem;
  };
  readonly newIssue?: {
    readonly noun: ForgeIssues['noun'];
    readonly method: string;
    readonly ask: (issue: NewIssue) => Readonly<Record<string, unknown>>;
    readonly item: (row: unknown) => ForgeItem;
    /** Leaves out the parts of the repository that the calls don't take. */
    readonly parts?: readonly string[] | undefined;
    /** The call that reads what a new one can be. */
    readonly types?: string | undefined;
  } | undefined;
  readonly review?: { readonly method: string; readonly ask: (review: Review) => Readonly<Record<string, unknown>> } | undefined;
  readonly configure?: string | undefined;
}

/**
 * Where the changes of a new pull request to `at` come from, as that repository names it. The branch of the project is
 * at `first`, the remote that it follows. Empty when it is `mainBranch`, the one they go into, or can't be named there.
 */
export function branchFor(
  at: RemoteRepository | undefined, first: RemoteRepository | undefined, branch: string | undefined, mainBranch: string | undefined,
): string {
  if (!at || !first || branch === undefined || branch === mainBranch) return '';
  if (at === first) return branch;
  return 'owner' in first ? `${first.owner}:${branch}` : '';
}

function readParts(parts: readonly string[], typed: string): Record<string, string> | undefined {
  const names = typed.trim().split('/').map((name) => name.trim());
  const [first = ''] = parts;
  if (names.includes('')) return undefined;
  if (parts.length === 1) return names.length > 1 ? { [first]: names.join('/') } : undefined;
  return names.length === parts.length ? Object.fromEntries(parts.map((part, i) => [part, names[i] ?? ''])) : undefined;
}

type Answer = Readonly<Record<string, unknown>>;

function forge({ parts, lists, checks, mainBranch: mainBranchMethod, newPullRequest, newIssue, review, configure, ...known }: Described): Forge {
  const placeOf = (repository: string, wanted = parts): Record<string, string> => {
    const place = readParts(parts, repository);
    if (!place) throw new Error(`A repository on ${known.name} is written as ${known.example}.`);
    return Object.fromEntries(Object.entries(place).filter(([part]) => wanted.includes(part)));
  };
  const { types: typesMethod } = newIssue ?? {};
  return {
    ...known,
    isRepository: (typed) => readParts(parts, typed) !== undefined,
    writeRepository: (repository: Answer) => parts.map((part) => String(repository[part] ?? '')).join('/'),
    lists: lists.map(({ label, method, rows, item, parts: wanted }) => ({
      label,
      readPage: async (call, repository, cursor) => {
        const answer = await call(method, { ...placeOf(repository, wanted), cursor }) as Answer;
        return { items: (answer[rows] as readonly unknown[]).map(item), nextCursor: answer['nextCursor'] as string | undefined };
      },
    })),
    readChecks: checks && (async (call, repository, branch) => {
      const answer = await call(checks.method, { ...placeOf(repository), ...checks.ask(branch) }) as Answer;
      return (answer[checks.rows] as readonly unknown[]).map(checks.check);
    }),
    readMainBranch: async (call, repository) => {
      const { mainBranch } = await call(mainBranchMethod, placeOf(repository)).catch(() => ({})) as { readonly mainBranch?: string };
      return mainBranch ?? 'main';
    },
    createPullRequest: async (call, repository, pullRequest) => (
      newPullRequest.item(await call(newPullRequest.method, { ...placeOf(repository), ...newPullRequest.ask(pullRequest) }))
    ),
    issues: newIssue && {
      noun: newIssue.noun,
      create: async (call, repository, issue) => (
        newIssue.item(await call(newIssue.method, { ...placeOf(repository, newIssue.parts), ...newIssue.ask(issue) }))
      ),
      readTypes: typesMethod === undefined ? undefined : (call, repository) => (
        call(typesMethod, placeOf(repository, newIssue.parts)) as Promise<ForgeIssueTypes>
      ),
    },
    sendReview: review && (async (call, repository, written) => {
      await call(review.method, { ...placeOf(repository), ...review.ask(written) });
    }),
    saveSignIn: async (call, typed) => {
      const filled = filledIn(typed);
      if (!configure) return storeKeys(call, filled);
      await call(configure, filled);
      return undefined;
    },
  };
}

/** As a row of GitHub and Forgejo. */
interface Numbered {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

const numbered = (row: unknown): ForgeItem => {
  const { number: id, title, state, url } = row as Numbered;
  return { id, name: `#${id}`, title, state, url };
};

interface AtGitLab {
  readonly iid: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

const atGitLab = (sign: '!' | '#') => (row: unknown): ForgeItem => {
  const { iid: id, title, state, webUrl: url } = row as AtGitLab;
  return { id, name: `${sign}${id}`, title, state: state === 'opened' ? 'open' : state, url };
};

interface AtBitbucket {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

const atBitbucket = (row: unknown): ForgeItem => {
  const { id, title, state, webUrl } = row as AtBitbucket;
  return { id, name: `#${id}`, title, state: state.toLowerCase(), url: webUrl };
};

interface AzurePullRequest {
  readonly pullRequestId: number;
  readonly title: string;
  readonly status: string;
  readonly url: string;
}

const azurePullRequest = (row: unknown): ForgeItem => {
  const { pullRequestId: id, title, status, url } = row as AzurePullRequest;
  return { id, name: `!${id}`, title, state: status, url };
};

interface AzureWorkItem {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly workItemType: string;
  readonly url: string;
}

const azureWorkItem = (row: unknown): ForgeItem => {
  const { id, title, state, workItemType, url } = row as AzureWorkItem;
  return { id, name: `${workItemType} ${id}`, title, state, url };
};

const FAILED: ReadonlySet<string> = new Set(['failure', 'failed', 'error', 'startup_failure', 'timed_out']);

const checked = (name: string, state: string, url: string | undefined): ForgeCheck => ({
  name, url, state: checkWords(state), hasPassed: state === 'success', hasFailed: FAILED.has(state),
});

const OWNER_AND_NAME = ['owner', 'repo'] as const;
const AZURE_PROJECT = ['organization', 'project'] as const;

const webhookSecret = (key: string, service: string, path: string): AccessField => ({
  key,
  label: 'Webhook secret',
  isSecret: true,
  help: `Only for a webhook, which tells GoodVibes at once how the checks you watch have ended. Make one up, and enter it in the webhook at ${service} too. The webhook goes to the address of GoodVibes with ${path} at its end.`,
});

const headAndBase = ({ title, sourceBranch: head, targetBranch: base, description: body }: NewPullRequest) => ({ title, head, base, ...(body ? { body } : {}) });
const sourceAndTarget = ({ description, ...pullRequest }: NewPullRequest) => ({ ...pullRequest, ...(description ? { description } : {}) });
const titleAndBody = ({ title, description: body }: NewIssue) => ({ title, ...(body ? { body } : {}) });
const titleAndDescription = ({ title, description, type }: NewIssue) => ({ title, ...(description ? { description } : {}), ...(type ? { type } : {}) });

export const FORGES: readonly Forge[] = [
  forge({
    id: 'github',
    name: 'GitHub',
    moduleId: 'forge-github',
    example: 'owner/name',
    pullRequest: 'pull request',
    parts: OWNER_AND_NAME,
    lists: [
      { label: 'Pull requests', method: 'github.pr.list', rows: 'pullRequests', item: numbered },
      { label: 'Issues', method: 'github.issues.list', rows: 'issues', item: numbered },
    ],
    checks: {
      method: 'github.checks',
      rows: 'checks',
      ask: (branch) => ({ ref: branch ?? 'HEAD' }),
      check: (row) => {
        const { name, status, conclusion, detailsUrl } = row as { readonly name: string; readonly status: string; readonly conclusion?: string | null; readonly detailsUrl?: string };
        return checked(name, conclusion ?? status, detailsUrl);
      },
    },
    mainBranch: 'github.mainBranch.get',
    newPullRequest: { method: 'github.pr.create', ask: headAndBase, item: numbered },
    newIssue: { noun: 'issue', method: 'github.issues.create', ask: titleAndBody, item: numbered },
    review: { method: 'github.pr.review', ask: ({ number, verdict: event, text: body }) => ({ number, event, body }) },
    signIn: [
      {
        key: 'GITHUB_TOKEN', label: 'Access token', isSecret: true, help: 'For private repositories, and to send reviews, new pull requests and new issues. What is public shows without it.',
      },
      { key: 'GITHUB_API_BASE', label: 'Address of your own server', help: 'Only for a GitHub of your own, as https://github.example.com.' },
      webhookSecret('GITHUB_WEBHOOK_SECRET', 'GitHub', '/api/webhooks/github'),
    ],
    serverField: 'GITHUB_API_BASE',
  }),
  forge({
    id: 'gitlab',
    name: 'GitLab',
    moduleId: 'forge-gitlab',
    example: 'group/project',
    pullRequest: 'merge request',
    parts: ['projectPath'],
    lists: [
      { label: 'Merge requests', method: 'gitlab.mrs.list', rows: 'mergeRequests', item: atGitLab('!') },
      { label: 'Issues', method: 'gitlab.issues.list', rows: 'issues', item: atGitLab('#') },
    ],
    checks: {
      method: 'gitlab.checks.get',
      rows: 'checks',
      ask: (branch) => (branch ? { ref: branch } : {}),
      check: (row) => {
        const { id, status, webUrl, of } = row as { readonly id: number; readonly status: string; readonly webUrl: string; readonly of?: string };
        return checked(`Pipeline ${id}${of ? ` of ${of}` : ''}`, status, webUrl);
      },
    },
    mainBranch: 'gitlab.mainBranch.get',
    newPullRequest: { method: 'gitlab.mrs.create', ask: sourceAndTarget, item: atGitLab('!') },
    newIssue: { noun: 'issue', method: 'gitlab.issues.create', ask: titleAndDescription, item: atGitLab('#') },
    signIn: [
      { key: 'GITLAB_TOKEN', label: 'Access token', isSecret: true },
      { key: 'GITLAB_API_BASE', label: 'Address of your own server', help: 'Only for a GitLab of your own, as https://gitlab.example.com.' },
      webhookSecret('GITLAB_WEBHOOK_SECRET', 'GitLab', '/api/webhooks/gitlab'),
    ],
    serverField: 'GITLAB_API_BASE',
  }),
  forge({
    id: 'forgejo',
    name: 'Forgejo or Gitea',
    moduleId: 'forge-forgejo',
    example: 'owner/name',
    pullRequest: 'pull request',
    parts: OWNER_AND_NAME,
    lists: [
      { label: 'Pull requests', method: 'forgejo.prs.list', rows: 'pullRequests', item: numbered },
      { label: 'Issues', method: 'forgejo.issues.list', rows: 'issues', item: numbered },
    ],
    checks: {
      method: 'forgejo.checks.get',
      rows: 'checks',
      ask: (branch) => (branch ? { ref: branch } : {}),
      check: (row) => {
        const { context, status, targetUrl } = row as { readonly context: string; readonly status: string; readonly targetUrl?: string };
        return checked(context, status, targetUrl);
      },
    },
    mainBranch: 'forgejo.mainBranch.get',
    newPullRequest: { method: 'forgejo.prs.create', ask: headAndBase, item: numbered },
    newIssue: { noun: 'issue', method: 'forgejo.issues.create', ask: titleAndBody, item: numbered },
    signIn: [
      { key: 'FORGEJO_API_BASE', label: 'Address of the server', help: 'As https://codeberg.org.' },
      { key: 'FORGEJO_TOKEN', label: 'Access token', isSecret: true },
      webhookSecret('FORGEJO_WEBHOOK_SECRET', 'Forgejo or Gitea', '/api/webhooks/forgejo'),
    ],
    serverField: 'FORGEJO_API_BASE',
  }),
  forge({
    id: 'bitbucket',
    name: 'Bitbucket',
    moduleId: 'forge-bitbucket',
    example: 'workspace/repository',
    pullRequest: 'pull request',
    parts: ['workspace', 'repoSlug'],
    lists: [
      { label: 'Pull requests', method: 'bitbucket.prs.list', rows: 'pullRequests', item: atBitbucket },
      { label: 'Issues', method: 'bitbucket.issues.list', rows: 'issues', item: atBitbucket },
    ],
    checks: {
      method: 'bitbucket.checks.get',
      rows: 'checks',
      ask: (branch) => (branch ? { ref: branch } : {}),
      check: (row) => {
        const { name, state, url } = row as { readonly name: string; readonly state: string; readonly url?: string };
        return checked(name, state, url);
      },
    },
    mainBranch: 'bitbucket.mainBranch.get',
    newPullRequest: { method: 'bitbucket.prs.create', ask: sourceAndTarget, item: atBitbucket },
    signIn: [
      { key: 'token', label: 'Access token', isSecret: true },
      { key: 'apiBase', label: 'Address of your own server', help: 'Only for a Bitbucket of your own, as https://bitbucket.example.com.' },
    ],
    serverField: 'apiBase',
    configure: 'bitbucket.configure',
  }),
  forge({
    id: 'azure-devops',
    name: 'Azure DevOps',
    moduleId: 'forge-azure-devops',
    example: 'organization/project/repository',
    pullRequest: 'pull request',
    parts: [...AZURE_PROJECT, 'repository'],
    lists: [
      { label: 'Pull requests', method: 'azdo.prs.list', rows: 'pullRequests', item: azurePullRequest },
      { label: 'Work items', method: 'azdo.workItems.list', rows: 'workItems', item: azureWorkItem, parts: AZURE_PROJECT },
    ],
    mainBranch: 'azdo.mainBranch.get',
    newPullRequest: { method: 'azdo.prs.create', ask: sourceAndTarget, item: azurePullRequest },
    newIssue: {
      noun: 'work item', method: 'azdo.workItems.create', ask: titleAndDescription, item: azureWorkItem, parts: AZURE_PROJECT, types: 'azdo.workItemTypes.list',
    },
    signIn: [
      { key: 'pat', label: 'Personal access token', isSecret: true },
      { key: 'apiBase', label: 'Address of your own server', help: 'Only for an Azure DevOps Server of your own, as https://devops.example.com.' },
    ],
    serverField: 'apiBase',
    configure: 'azdo.configure',
  }),
];
