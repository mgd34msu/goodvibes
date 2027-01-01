/**
 * With these the agent opens a pull request or an issue, wherever the project has its repository. They make the same calls as
 * the forms in the apps, so what a service is called or wants is known in one place.
 */
import {
  branchFor, FORGES, jiraFieldsOf, jiraTypeOf, readLinearTeams, type Forge, type ForgeItem, type JiraIssue, type JiraIssueField,
  type JiraIssueFields, type JiraIssueTypes, type LinearIssue, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { chatsOf, firstChars, type ForgeId, type ModuleChats, type ProjectRemotes, type RemoteRepository, type RpcOutcome } from '@goodvibes/contracts';
import type { CoreToolDefinition, ToolExecutionContext, ToolRunOutput } from '@goodvibes/tools-core';
import { z } from 'zod';

const AT_FORGES = ['github', 'gitlab', 'forgejo', 'bitbucket', 'azure-devops'] as const satisfies readonly ForgeId[];
const MAX_TITLE = 512;
const MAX_TEXT = 65_536;
const LABEL_CHARS = 120;

class CallRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

/** Where something is opened. */
interface Target {
  readonly forge: Forge;
  /** With all its parts, as the service writes it. */
  readonly repository: string;
  /** The remote of the project that leads there, if there is one. */
  readonly at: RemoteRepository | undefined;
  readonly remotes: ProjectRemotes;
}

const forgeCalled = (id: ForgeId): Forge => {
  const forge = FORGES.find((one) => one.id === id);
  if (!forge) throw new Error(`GoodVibes doesn't know ${id}.`);
  return forge;
};

const withThe = (noun: string, { name, title, url }: ForgeItem): string => `Opened ${noun === 'work item' ? name : `the ${noun} ${name}`} "${title}": ${url}`;

/** The repository that is meant: the one that is named, or that of the project. */
async function targetOf(call: ProgramRpcCall, folder: string, service: ForgeId | undefined, repository: string | undefined): Promise<Target> {
  const remotes = await call('git.remotes', { cwd: folder }) as ProjectRemotes;
  const own = new Map<string, RemoteRepository>();
  for (const one of remotes.repositories) {
    if (service !== undefined && one.forge !== service) continue;
    const key = `${one.forge} ${forgeCalled(one.forge).writeRepository(one)}`;
    if (!own.has(key)) own.set(key, one);
  }
  const wanted = repository?.trim();
  const isWanted = (one: RemoteRepository): boolean => forgeCalled(one.forge).writeRepository(one).toLowerCase() === wanted?.toLowerCase();
  const [first, ...others] = [...own.values()].filter((one) => !wanted || isWanted(one));
  if (first && others.length > 0) {
    const all = [first, ...others].map((one) => `${forgeCalled(one.forge).writeRepository(one)} at ${one.forge} (remote ${one.remote})`);
    throw new Error(`This project has several repositories: ${all.join(', ')}. Name the one that is meant with service and repository.`);
  }
  if (first) {
    const forge = forgeCalled(first.forge);
    if (!first.isSetUp) {
      throw new Error(`This repository is on ${first.server}, and GoodVibes isn't set up for that server. The user can enter its address and a token in GoodVibes, at the sign-in for ${forge.name}.`);
    }
    return { forge, repository: forge.writeRepository(first), at: first, remotes };
  }
  if (!wanted) throw new Error(`This project has no remote at ${service ? forgeCalled(service).name : 'a service that GoodVibes knows'}. Name the repository${service ? '' : ' and its service'}.`);
  const [another] = remotes.repositories;
  const forge = service ? forgeCalled(service) : another && forgeCalled(another.forge);
  if (!forge) throw new Error('Say with service where this repository is.');
  if (!forge.isRepository(wanted)) throw new Error(`A repository on ${forge.name} is written as ${forge.example}.`);
  return { forge, repository: wanted, at: undefined, remotes };
}

/** What Jira wants for a field, for one that has to be filled in. */
const fieldText = ({ name, kind, options = [] }: JiraIssueField): string =>
  `"${name}" (${options.length > 0 ? `${kind === 'choices' ? 'some' : 'one'} of ${options.slice(0, 30).map((option) => option.name).join(', ')}${options.length > 30 ? ' and more' : ''}` : kind})`;

interface IssueInput {
  readonly title: string;
  readonly description?: string | undefined;
  readonly service?: ForgeId | 'jira' | 'linear' | undefined;
  readonly repository?: string | undefined;
  readonly project?: string | undefined;
  readonly type?: string | undefined;
  readonly parent?: string | undefined;
  readonly fields?: Readonly<Record<string, string>> | undefined;
}

async function openAtJira(call: ProgramRpcCall, { title, description, project, type: asked, parent, fields = {} }: IssueInput, signal: AbortSignal): Promise<string> {
  const projectKey = project?.trim();
  if (!projectKey) throw new Error('Name the project at Jira with its key, such as ENG.');
  const types = await call('jira.issueTypes.list', { projectKey }) as JiraIssueTypes;
  const isSame = (name: string, other: string): boolean => name.trim().toLowerCase() === other.trim().toLowerCase();
  const type = asked?.trim() ? types.issueTypes.find(({ name }) => isSame(name, asked)) : jiraTypeOf(types, undefined);
  if (!type) throw new Error(`The project ${projectKey} at Jira has these types of issues: ${types.issueTypes.map(({ name }) => name).join(', ')}.`);
  if (type.isSubtask && !parent?.trim()) throw new Error(`A ${type.name} belongs to another issue. Name that one with parent.`);
  const known = jiraFieldsOf(await call('jira.issueFields.list', { projectKey, issueTypeId: type.id }) as JiraIssueFields, type);
  const values: Record<string, string> = {};
  const unknown: string[] = [];
  for (const [name, value] of Object.entries(fields)) {
    const field = known.find((one) => one.id === name || isSame(one.name, name));
    if (!field) {
      unknown.push(name);
      continue;
    }
    // The names of what can be chosen are what the agent knows, and Jira takes them as well.
    values[field.id] = value;
  }
  if (unknown.length > 0) throw new Error(`A ${type.name} in ${projectKey} has no field called ${unknown.join(', ')}. It has: ${known.map(({ name }) => name).join(', ')}.`);
  const isMissing = ({ id, isRequired }: JiraIssueField): boolean => isRequired && !values[id]?.trim() && !(id === 'description' && description?.trim());
  const missing = known.filter(isMissing);
  if (missing.length > 0) throw new Error(`For a ${type.name} in ${projectKey}, Jira also needs these fields: ${missing.map(fieldText).join('; ')}.`);
  signal.throwIfAborted();
  const { key, url } = await call('jira.issues.create', {
    projectKey,
    summary: title,
    issueTypeId: type.id,
    ...(description?.trim() ? { description } : {}),
    ...(parent?.trim() ? { parentKey: parent.trim() } : {}),
    ...(Object.keys(values).length > 0 ? { fields: values } : {}),
    isMarkdown: true,
  }) as JiraIssue;
  return `Opened ${key} "${title}" at Jira${url ? `: ${url}` : '.'}`;
}

async function openAtLinear(call: ProgramRpcCall, { title, description, project }: IssueInput, signal: AbortSignal): Promise<string> {
  let team = project?.trim();
  if (!team) {
    const teams = await readLinearTeams(call);
    if (teams.length !== 1) throw new Error(`Name the team at Linear with project. There are: ${teams.map(({ key, name }) => `${key} (${name})`).join(', ') || 'none'}.`);
    team = teams[0]?.key ?? '';
  }
  signal.throwIfAborted();
  const { identifier, url } = await call('linear.issues.create', { team, title, ...(description?.trim() ? { description } : {}) }) as LinearIssue;
  return `Opened ${identifier} "${title}" at Linear: ${url}`;
}

export interface ForgeToolsHost {
  readonly invoke: (method: string, params: unknown) => Promise<RpcOutcome>;
  readonly chats: ModuleChats;
}

export function createForgeTools({ invoke, chats: known }: ForgeToolsHost): readonly CoreToolDefinition[] {
  const chats = chatsOf(known, 'your accounts for pull requests and issues');
  const call: ProgramRpcCall = async (method, params) => {
    const outcome = await invoke(method, params);
    if (!outcome.ok) throw new CallRefused(outcome.code, outcome.message);
    return outcome.result;
  };
  const inChat = async ({ sessionId }: ToolExecutionContext, open: () => Promise<string>): Promise<ToolRunOutput> => {
    const { refusal } = chats.ofTool(sessionId);
    if (refusal !== undefined) return { ok: false, output: '', error: refusal };
    try {
      return { ok: true, output: await open() };
    } catch (err) {
      return { ok: false, output: '', error: err instanceof Error ? err.message : String(err) };
    }
  };

  const pullRequest: CoreToolDefinition<{
    readonly title: string;
    readonly description?: string | undefined;
    readonly branch?: string | undefined;
    readonly into?: string | undefined;
    readonly service?: ForgeId | undefined;
    readonly repository?: string | undefined;
  }> = {
    name: 'pull_request_open',
    riskClass: 'network',
    description: 'Open a pull request (at GitLab a merge request) in the repository of the project you work in, or in another one, at GitHub, GitLab, Forgejo, '
      + 'Gitea, Bitbucket or Azure DevOps. The branch with the changes has to be pushed there first.',
    inputSchema: z.object({
      title: z.string().trim().min(1).max(MAX_TITLE),
      description: z.string().max(MAX_TEXT).optional().describe('In Markdown'),
      branch: z.string().trim().min(1).max(256).optional().describe('The branch with the changes; owner:branch for one in a fork. Without it, the one that is checked out'),
      into: z.string().trim().min(1).max(256).optional().describe('The branch they go into. Without it, the main one'),
      service: z.enum(AT_FORGES).optional().describe('Only needed for a repository that is no remote of the project; Gitea is forgejo'),
      repository: z.string().trim().min(1).max(400).optional().describe('Another one than that of the project, as owner/name; at Azure DevOps as organization/project/repository'),
    }),
    describeActivity: ({ title, repository }) => ({
      label: firstChars(`Opening a pull request${repository ? ` in ${repository}` : ''}: ${title}`, LABEL_CHARS), ...(repository ? { detail: repository } : {}),
    }),
    execute: ({ title, description, branch, into, service, repository }, ctx) => inChat(ctx, async () => {
      const { forge, repository: place, at, remotes } = await targetOf(call, ctx.workspaceRoot, service, repository);
      const mainBranch = at?.mainBranch ?? (branch !== undefined && into !== undefined ? into : await forge.readMainBranch(call, place));
      const sourceBranch = branch ?? branchFor(at, remotes.repositories[0], remotes.branch, mainBranch);
      const targetBranch = into ?? mainBranch;
      if (!sourceBranch) {
        throw new Error(remotes.branch === undefined
          ? 'No branch is checked out here. Name the one with the changes.'
          : `${remotes.branch} is checked out here, which is no branch with changes for ${place}. Name the one with the changes, or make one and push it.`);
      }
      ctx.signal.throwIfAborted();
      const opened = await forge.createPullRequest(call, place, { title, sourceBranch, targetBranch, description }).catch((err: unknown) => {
        if (!(err instanceof CallRefused) || err.code !== 'SERVICE_REFUSED') throw err;
        throw new Error(`${err.message} It was to bring ${sourceBranch} into ${targetBranch} in ${place}. Both have to be at ${forge.name}: push the first one if you haven't.`);
      });
      return `${withThe(forge.pullRequest, opened)} (${sourceBranch} into ${targetBranch}, in ${place} at ${forge.name}).`;
    }),
  };

  const issue: CoreToolDefinition<IssueInput> = {
    name: 'issue_open',
    riskClass: 'network',
    description: 'Open an issue in the repository of the project you work in, or in another one, at GitHub, GitLab, Forgejo, Gitea or Azure DevOps (a work item there), or at Jira or Linear.',
    inputSchema: z.object({
      title: z.string().trim().min(1).max(MAX_TITLE),
      description: z.string().max(MAX_TEXT).optional().describe('In Markdown'),
      service: z.enum([...AT_FORGES, 'jira', 'linear']).optional().describe('Needed for Jira and Linear, and for a repository that is no remote of the project; Gitea is forgejo'),
      repository: z.string().trim().min(1).max(400).optional().describe('Another one than that of the project, as owner/name; at Azure DevOps as organization/project/repository'),
      project: z.string().trim().min(1).max(255).optional().describe('At Jira the key of the project, at Linear the key or the name of the team'),
      type: z.string().trim().min(1).max(128).optional().describe('At Jira and Azure DevOps, such as Bug or Task. Without it, the usual one of the project'),
      parent: z.string().trim().min(1).max(255).optional().describe('At Jira the key of the issue that a subtask belongs to'),
      fields: z.record(z.string().min(1).max(255), z.string().max(MAX_TEXT)).optional().describe('At Jira what else it holds, by the names of the fields; several choices with commas between them, long texts in Markdown'),
    }),
    describeActivity: ({ title, repository, service, project }) => {
      const tracker = service === 'jira' ? ' at Jira' : service === 'linear' ? ' at Linear' : '';
      const place = tracker ? project : repository;
      return { label: firstChars(`Opening an issue${place ? ` in ${place}` : ''}${tracker}: ${title}`, LABEL_CHARS), ...(place ? { detail: place } : {}) };
    },
    execute: (input, ctx) => inChat(ctx, async () => {
      const { title, description, service, repository, type } = input;
      if (service === 'jira') return openAtJira(call, input, ctx.signal);
      if (service === 'linear') return openAtLinear(call, input, ctx.signal);
      const { forge, repository: place } = await targetOf(call, ctx.workspaceRoot, service, repository);
      if (!forge.issues) throw new Error(`${forge.name} has no issues. Ask the user where this one belongs.`);
      ctx.signal.throwIfAborted();
      const opened = await forge.issues.create(call, place, { title, description, type });
      const leftOut = type && !forge.issues.readTypes ? ` ${forge.name} has no types of issues, so "${type}" was left out.` : '';
      return `${withThe(forge.issues.noun, opened)} (in ${place} at ${forge.name}).${leftOut}`;
    }),
  };
  return [pullRequest as CoreToolDefinition, issue as CoreToolDefinition];
}
