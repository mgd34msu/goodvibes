/** Issues on Jira, as the apps look for them, show them and make new ones. */
import type { ListPage } from '@goodvibes/contracts/paged-list';
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';

export interface JiraIssue {
  readonly id: string;
  readonly key: string;
  readonly summary: string;
  readonly status: string;
  readonly url?: string | undefined;
}

/** What an issue can be, such as a task or a bug. */
export interface JiraIssueType {
  readonly id: string;
  readonly name: string;
  /** It belongs to another issue. */
  readonly isSubtask: boolean;
}

/** Those of one project. */
export interface JiraIssueTypes {
  readonly issueTypes: readonly JiraIssueType[];
  /** The ID of the one an issue becomes when none is chosen. */
  readonly preset: string;
}

export interface NewJiraIssue {
  /** The key of the project. */
  readonly project: string;
  readonly title: string;
  /** The ID of the type that was chosen. */
  readonly type?: string | undefined;
  /** The key of the issue that a subtask belongs to. */
  readonly parent?: string | undefined;
}

export const JIRA_SIGN_IN: readonly AccessField[] = [
  { key: 'JIRA_BASE_URL', label: 'Address of your Jira', help: 'As https://your-team.atlassian.net.' },
  { key: 'JIRA_EMAIL', label: 'Your email address there', help: 'Leave it empty for a Jira on a server of your own.' },
  { key: 'JIRA_API_TOKEN', label: 'API token', isSecret: true },
];

/** A Jira of one's own wants the token alone, so an email address that is saved for another Jira goes with the old address. */
export function jiraSignInOf(typed: Readonly<Record<string, string>>): Readonly<Record<string, string | null>> {
  const entered = filledIn(typed);
  const { JIRA_BASE_URL: address, JIRA_EMAIL: email } = entered;
  const isOwn = address !== undefined && URL.canParse(address) && !/\.atlassian\.(?:net|com)$/i.test(new URL(address).hostname);
  return isOwn && email === undefined ? { ...entered, JIRA_EMAIL: null } : entered;
}

export const MY_OPEN_JIRA_ISSUES = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';

/** A search in the language of Jira, and the one to make in its place when Jira doesn't take it. */
export interface JiraSearch {
  readonly jql: string;
  readonly jqlIfRefused?: string | undefined;
  /** It has signs that compare something in the language of Jira, so the person is told why Jira didn't take it. */
  readonly hasSigns?: boolean | undefined;
}

export interface JiraIssuePage extends ListPage<JiraIssue> {
  /** What stands above the hits, when words were searched in place of what Jira didn't take. */
  readonly note?: string | undefined;
}

/** A list or a function behind `in`, what a field is, what became of one whose changes Jira keeps, or an order. */
const LIKE_JQL = new RegExp([
  String.raw`\bin(?:\s+\w+)?\s*\(`,
  String.raw`\b(?:is|was|changed)\b.*\b(?:empty|null|by|after|before|during|from|to)\b`,
  String.raw`\b(?:assignee|fixversion|priority|reporter|resolution|status)\s+(?:was|changed)\b`,
  String.raw`\border\s+by\b`,
].join('|'), 'i');

/**
 * What is looked for: the language of Jira can be typed, the key of an issue, or just words. Words can look like one of
 * the others, as "page is empty after reload" and "utf-8" do, and only Jira knows which it is.
 */
export function jiraSearchFor(typed: string): JiraSearch {
  const text = typed.trim();
  // An arrow, as in "Login -> page", compares nothing.
  const hasSigns = /[=~<>]/.test(text.replace(/[-=]+>/g, ' '));
  // Signs have a meaning of their own in a search for words, and so have AND, OR and NOT when they are written like this.
  const words = text.split(/[^\p{L}\p{M}\p{N}_.@'-]+/u)
    .map((word) => (/^(?:AND|OR|NOT)$/.test(word) ? word.toLowerCase() : word.replace(/^-+/, '')))
    .filter(Boolean)
    .join(' ');
  if (words === '') return { jql: hasSigns ? text : MY_OPEN_JIRA_ISSUES };
  const inWords = `text ~ "${words}" ORDER BY updated DESC`;
  if (hasSigns) return { jql: text, jqlIfRefused: inWords, hasSigns };
  if (/^[a-z][a-z0-9_]*-\d+$/i.test(text)) return { jql: `key = ${text.toUpperCase()}`, jqlIfRefused: inWords };
  return LIKE_JQL.test(text) ? { jql: text, jqlIfRefused: inWords } : { jql: inWords };
}

export async function readJiraIssues(call: ProgramRpcCall, { jql, jqlIfRefused, hasSigns }: JiraSearch, cursor: string): Promise<JiraIssuePage> {
  const { issues: items, nextCursor, refusal } = await call('jira.issues.search', { jql, jqlIfRefused, cursor }) as {
    readonly issues: readonly JiraIssue[]; readonly nextCursor?: string; readonly refusal?: string;
  };
  return { items, nextCursor, note: hasSigns && refusal ? `Searched as words, because Jira doesn't take it as JQL: ${refusal}` : undefined };
}

export const jiraProjectsOf = (issues: readonly JiraIssue[]): readonly string[] => [...new Set(issues.map(({ key }) => key.replace(/-\d+$/, '')))];

const MOST_IN_TITLE = 255;
export const JIRA_TITLE_HELP = `Up to ${MOST_IN_TITLE} characters.`;

/** Why Jira takes no issue with this title, for a pasted text for example. */
export const jiraTitleProblem = (title: string): string | undefined =>
  (title.trim().length > MOST_IN_TITLE ? `A title on Jira can have up to ${MOST_IN_TITLE} characters, and this one has ${title.trim().length}.` : undefined);

/** The type that is chosen, as long as the project has it, and otherwise the preset one. */
export const jiraTypeOf = ({ issueTypes, preset }: JiraIssueTypes, chosen: string | undefined): JiraIssueType | undefined =>
  issueTypes.find(({ id }) => id === chosen) ?? issueTypes.find(({ id }) => id === preset);

/** `types` are those of the project; while they are missing, the service takes the preset one if none was chosen. */
export function createJiraIssue(call: ProgramRpcCall, { project, title, type: chosen, parent }: NewJiraIssue, types: JiraIssueTypes | undefined): Promise<JiraIssue> {
  const type = types && jiraTypeOf(types, chosen);
  const issueTypeId = type?.id ?? chosen;
  const parentKey = type?.isSubtask === false ? undefined : parent?.trim();
  return call('jira.issues.create', {
    projectKey: project.trim(),
    summary: title.trim(),
    ...(issueTypeId ? { issueTypeId } : {}),
    ...(parentKey ? { parentKey } : {}),
  }) as Promise<JiraIssue>;
}
