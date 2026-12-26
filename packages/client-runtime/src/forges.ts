/** Bitbucket and Azure DevOps, as the apps show and use them. */
import type { ListPage } from '@goodvibes/contracts/paged-list';
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';

/** A pull request, an issue or a work item. */
export interface ForgeItem {
  readonly id: number;
  /** With its number, as the service writes it. */
  readonly name: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

/** What was typed, by the name of its field. */
export type Typed = Readonly<Record<string, string>>;

export interface ForgeList {
  /** As a heading, in the plural. */
  readonly label: string;
  /** What has to be typed for it. */
  readonly needs: readonly string[];
  readonly readPage: (call: ProgramRpcCall, place: Typed, cursor: string) => Promise<ListPage<ForgeItem>>;
}

export interface NewPullRequest {
  readonly title: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly description?: string | undefined;
}

export interface Forge {
  readonly name: string;
  readonly moduleId: string;
  /** Where its lists come from. */
  readonly place: ReadonlyArray<{ readonly key: string; readonly label: string }>;
  readonly lists: readonly ForgeList[];
  readonly signIn: readonly AccessField[];
  readonly createPullRequest: (call: ProgramRpcCall, place: Typed, pullRequest: NewPullRequest) => Promise<ForgeItem>;
  readonly saveSignIn: (call: ProgramRpcCall, typed: Typed) => Promise<void>;
}

interface AtBitbucket {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly webUrl: string;
}

interface AzurePullRequest {
  readonly pullRequestId: number;
  readonly title: string;
  readonly status: string;
  readonly url: string;
}

interface AzureWorkItem {
  readonly id: number;
  readonly title: string;
  readonly state: string;
  readonly workItemType: string;
  readonly url: string;
}

interface Page {
  readonly nextCursor?: string | undefined;
}

const atBitbucket = ({ id, title, state, webUrl }: AtBitbucket): ForgeItem => ({ id, name: `#${id}`, title, state: state.toLowerCase(), url: webUrl });

const azurePullRequest = ({ pullRequestId: id, title, status, url }: AzurePullRequest): ForgeItem => ({ id, name: `!${id}`, title, state: status, url });

const azureWorkItem = ({ id, title, state, workItemType, url }: AzureWorkItem): ForgeItem => ({ id, name: `${workItemType} ${id}`, title, state, url });

/** Only what is asked for, so that a field of one list does not go along to another. */
function placeOf(typed: Typed, needs: readonly string[]): Record<string, string> {
  return Object.fromEntries(needs.map((key) => [key, typed[key]?.trim() ?? '']));
}

const BITBUCKET_PLACE = ['workspace', 'repoSlug'] as const;
const AZURE_PLACE = ['organization', 'project', 'repository'] as const;
const AZURE_PROJECT = ['organization', 'project'] as const;

const WEBHOOK_SECRET: AccessField = { key: 'webhookSecret', label: 'Webhook secret', isSecret: true, help: 'Only when the service sends webhooks to GoodVibes.' };

export const FORGES: readonly Forge[] = [
  {
    name: 'Bitbucket',
    moduleId: 'forge-bitbucket',
    place: [{ key: 'workspace', label: 'Workspace' }, { key: 'repoSlug', label: 'Repository' }],
    lists: [
      {
        label: 'Pull requests',
        needs: BITBUCKET_PLACE,
        readPage: async (call, place, cursor) => {
          const answer = await call('bitbucket.prs.list', { ...placeOf(place, BITBUCKET_PLACE), cursor }) as Page & { readonly pullRequests: readonly AtBitbucket[] };
          return { items: answer.pullRequests.map(atBitbucket), nextCursor: answer.nextCursor };
        },
      },
      {
        label: 'Issues',
        needs: BITBUCKET_PLACE,
        readPage: async (call, place, cursor) => {
          const answer = await call('bitbucket.issues.list', { ...placeOf(place, BITBUCKET_PLACE), cursor }) as Page & { readonly issues: readonly AtBitbucket[] };
          return { items: answer.issues.map(atBitbucket), nextCursor: answer.nextCursor };
        },
      },
    ],
    signIn: [
      { key: 'token', label: 'Access token', isSecret: true },
      { key: 'apiBase', label: 'Address of your own server', help: 'Only for a Bitbucket of your own, as https://bitbucket.example.com/2.0.' },
      WEBHOOK_SECRET,
    ],
    createPullRequest: async (call, place, pullRequest) => (
      atBitbucket(await call('bitbucket.prs.create', { ...placeOf(place, BITBUCKET_PLACE), ...pullRequest }) as AtBitbucket)
    ),
    saveSignIn: async (call, typed) => { await call('bitbucket.configure', filledIn(typed)); },
  },
  {
    name: 'Azure DevOps',
    moduleId: 'forge-azure-devops',
    place: [{ key: 'organization', label: 'Organization' }, { key: 'project', label: 'Project' }, { key: 'repository', label: 'Repository' }],
    lists: [
      {
        label: 'Pull requests',
        needs: AZURE_PLACE,
        readPage: async (call, place, cursor) => {
          const answer = await call('azdo.prs.list', { ...placeOf(place, AZURE_PLACE), cursor }) as Page & { readonly pullRequests: readonly AzurePullRequest[] };
          return { items: answer.pullRequests.map(azurePullRequest), nextCursor: answer.nextCursor };
        },
      },
      {
        label: 'Work items',
        needs: AZURE_PROJECT,
        readPage: async (call, place, cursor) => {
          const answer = await call('azdo.workItems.list', { ...placeOf(place, AZURE_PROJECT), cursor }) as Page & { readonly workItems: readonly AzureWorkItem[] };
          return { items: answer.workItems.map(azureWorkItem), nextCursor: answer.nextCursor };
        },
      },
    ],
    signIn: [
      { key: 'pat', label: 'Personal access token', isSecret: true },
      { key: 'apiBase', label: 'Address of your own server', help: 'Only for an Azure DevOps Server of your own, as https://devops.example.com.' },
      WEBHOOK_SECRET,
    ],
    createPullRequest: async (call, place, pullRequest) => (
      azurePullRequest(await call('azdo.prs.create', { ...placeOf(place, AZURE_PLACE), ...pullRequest }) as AzurePullRequest)
    ),
    saveSignIn: async (call, typed) => { await call('azdo.configure', filledIn(typed)); },
  },
];
