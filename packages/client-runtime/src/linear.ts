/** Issues on Linear, as the apps list them, change their status and make new ones. */
import type { ListPage } from '@goodvibes/contracts/paged-list';
import type { IssueStatusChoice } from './jira.ts';
import type { ProgramRpcCall } from './program-models.ts';
import type { AccessField } from './sign-in-fields.ts';

export interface LinearIssue {
  readonly id: string;
  /** With its number, such as ENG-12. */
  readonly identifier: string;
  readonly title: string;
  readonly state: string;
  readonly url: string;
}

export interface LinearTeam {
  readonly id: string;
  /** What the numbers of its issues begin with. */
  readonly key: string;
  readonly name: string;
}

export interface NewLinearIssue {
  /** The ID of the team that was chosen. */
  readonly team?: string | undefined;
  readonly title: string;
}

export const LINEAR_SIGN_IN: readonly AccessField[] = [
  { key: 'LINEAR_API_KEY', label: 'API key', isSecret: true, help: 'You make one in Linear, in the settings under Security & access.' },
];

export async function readLinearTeams(call: ProgramRpcCall): Promise<readonly LinearTeam[]> {
  return (await call('linear.teams.list', {}) as { readonly teams?: readonly LinearTeam[] }).teams ?? [];
}

export interface LinearSearch {
  /** Empty for the issues of all teams. */
  readonly teamKey: string;
  /** What each of them has in its title or description, or the number of one. Empty for all. */
  readonly words: string;
}

export async function readLinearIssues(call: ProgramRpcCall, { teamKey, words }: LinearSearch, cursor: string): Promise<ListPage<LinearIssue>> {
  const { issues: items, nextCursor } = await call('linear.issues.list', {
    ...(teamKey ? { teamKey } : {}), ...(words.trim() ? { words: words.trim() } : {}), cursor,
  }) as { readonly issues: readonly LinearIssue[]; readonly nextCursor?: string };
  return { items, nextCursor };
}

/** What the status of an issue can be changed to, without the one it has. */
export async function readLinearStatuses(call: ProgramRpcCall, { id }: LinearIssue): Promise<readonly IssueStatusChoice[]> {
  const { stateId, states } = await call('linear.issues.get', { id }) as {
    readonly stateId: string; readonly states: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  };
  return states.filter((state) => state.id !== stateId).map((state) => ({ id: state.id, label: state.name, status: state.name, fields: [] }));
}

export const changeLinearStatus = (call: ProgramRpcCall, { id }: LinearIssue, { id: stateId }: IssueStatusChoice): Promise<unknown> =>
  call('linear.issues.update', { id, stateId });

/** The team a new issue is for: the chosen one, or the only one there is. */
export const linearTeamOf = (teams: readonly LinearTeam[], chosen: string | undefined): LinearTeam | undefined =>
  (teams.length === 1 ? teams[0] : teams.find(({ id }) => id === chosen));

export const createLinearIssue = (call: ProgramRpcCall, { id: teamId }: Pick<LinearTeam, 'id'>, title: string): Promise<LinearIssue> =>
  call('linear.issues.create', { teamId, title: title.trim() }) as Promise<LinearIssue>;
