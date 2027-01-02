/** Issues on Jira, as the apps look for them, show them, change their status and make new ones. */
import type { ListPage } from '@goodvibes/contracts/paged-list';
import type { ProgramRpcCall } from './program-models.ts';
import { isRefused } from './rpc-error.ts';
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

/** What an issue of one type can hold besides its project, its type and its title. */
export interface JiraIssueField {
  readonly id: string;
  readonly name: string;
  /** `words` are several with spaces between them, `names` several with commas. */
  readonly kind: 'text' | 'long' | 'number' | 'date' | 'time' | 'choice' | 'choices' | 'words' | 'names' | 'person' | 'people';
  /** Jira makes no issue without it, or changes no status. */
  readonly isRequired: boolean;
  /** What can be chosen, for a `choice` or `choices`. */
  readonly options?: ReadonlyArray<{ readonly id: string; readonly name: string }> | undefined;
}

/** Those of one type in one project. */
export interface JiraIssueFields {
  readonly fields: readonly JiraIssueField[];
}

/** What the status of an issue can be changed to, on Jira or on Linear. */
export interface IssueStatusChoice {
  readonly id: string;
  readonly label: string;
  /** The status it has then. */
  readonly status: string;
  /** What has to be filled in for it. After Jira refused the change, also what else can be. */
  readonly fields: readonly JiraIssueField[];
}

/** When there is no choice. The services don't say which of the two it is. */
export const NO_OTHER_STATUS = 'It has no other status to go to now, or your account may not change it.';

/** What was entered for the fields, by their IDs. An option stands there with its ID, and several with commas between them. */
export type JiraFieldValues = Readonly<Record<string, string | undefined>>;

export interface NewJiraIssue {
  /** The key of the project. */
  readonly project: string;
  readonly title: string;
  /** The ID of the type that was chosen. */
  readonly type?: string | undefined;
  /** The key of the issue that a subtask belongs to. */
  readonly parent?: string | undefined;
  readonly values?: JiraFieldValues | undefined;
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

/** The fields of `type`. The issue that a subtask belongs to has a place of its own in both apps. */
export const jiraFieldsOf = ({ fields }: JiraIssueFields, { isSubtask }: JiraIssueType): readonly JiraIssueField[] =>
  fields.filter(({ id }) => !isSubtask || id !== 'parent');

/** What is filled in for a field. An option that another project or type had is not there any more. */
export function jiraValueOf({ options, kind }: JiraIssueField, entered = ''): string {
  if (options === undefined) return entered.trim();
  const isThere = (id: string): boolean => options.some((option) => option.id === id);
  return kind === 'choice' ? (isThere(entered) ? entered : '') : entered.split(',').filter(isThere).join(',');
}

/** What is chosen of the options, as a list of names. */
export function jiraChoiceOf(field: JiraIssueField, entered: string | undefined): string {
  const chosen = jiraValueOf(field, entered);
  const ids = field.kind === 'choice' ? [chosen] : chosen.split(',');
  return (field.options ?? []).filter(({ id }) => ids.includes(id)).map(({ name }) => name).join(', ');
}

/** With `id` chosen, or not any more when it was. */
export function toggledJiraOption(entered: string | undefined, id: string): string {
  const ids = (entered ?? '').split(',').filter(Boolean);
  return (ids.includes(id) ? ids.filter((other) => other !== id) : [...ids, id]).join(',');
}

/** What a form shows, which is what Jira needs, what is filled in and what was `added` to it, and what else could be added. */
export function jiraFieldsShown(fields: readonly JiraIssueField[], values: JiraFieldValues, added: readonly string[]): {
  readonly shown: readonly JiraIssueField[]; readonly others: readonly JiraIssueField[];
} {
  const isShown = (field: JiraIssueField): boolean => field.isRequired || added.includes(field.id) || jiraValueOf(field, values[field.id]) !== '';
  return { shown: fields.filter(isShown), others: fields.filter((field) => !isShown(field)) };
}

/** The names of what Jira needs and is still missing. */
export const jiraFieldsMissing = (fields: readonly JiraIssueField[], values: JiraFieldValues): readonly string[] =>
  fields.filter((field) => field.isRequired && jiraValueOf(field, values[field.id]) === '').map(({ name }) => name);

/** How a field is filled in, where its name doesn't say it. */
export function jiraFieldHelp({ id, kind }: JiraIssueField): string | undefined {
  if (id === 'parent') return 'Its key, as ENG-12.';
  if (id === 'timetracking') return 'As 3h 30m.';
  switch (kind) {
    case 'words': return 'Several with spaces between them.';
    case 'names': return 'Several with commas between them.';
    case 'person': return 'A name or an email address.';
    case 'people': return 'Names or email addresses with commas between them.';
    case 'date': return 'As 2026-12-31.';
    case 'time': return 'As 2026-12-31 14:30.';
    default: return undefined;
  }
}

/** The time that was entered is meant as it is here, wherever the service runs. */
function sentAs(field: JiraIssueField, entered: string | undefined): string {
  const value = jiraValueOf(field, entered);
  const at = field.kind === 'time' ? Date.parse(value) : Number.NaN;
  return Number.isNaN(at) ? value : new Date(at).toISOString();
}

/** What is filled in of these fields, as the service is given it. */
function sentFields(fields: readonly JiraIssueField[], values: JiraFieldValues): { readonly fields?: Readonly<Record<string, string>> } {
  const filled = fields.map((field) => [field.id, sentAs(field, values[field.id])] as const).filter(([, value]) => value !== '');
  return filled.length > 0 ? { fields: Object.fromEntries(filled) } : {};
}

/** Where Jira lets an issue go from its status. Several ways can lead to the same one. */
export async function readJiraStatuses(call: ProgramRpcCall, { key: issueKey }: JiraIssue, withAllFields = false): Promise<readonly IssueStatusChoice[]> {
  const { steps } = await call('jira.issues.get', { issueKey, ...(withAllFields ? { withAllFields } : {}) }) as {
    readonly steps: ReadonlyArray<{ readonly id: string; readonly name: string; readonly status: string; readonly fields: readonly JiraIssueField[] }>;
  };
  return steps.map(({ id, name, status, fields }) => (
    { id, label: name.toLowerCase() === status.toLowerCase() ? status : `${status} (${name})`, status, fields }
  ));
}

/**
 * The choice with all that can be filled in for it, once Jira refused the change. What a workflow needs by a rule of its
 * own, Jira says only then. Nothing when that can't be the reason, or when all of it was there already.
 */
export async function jiraStatusWithAllFields(call: ProgramRpcCall, issue: JiraIssue, { id, fields }: IssueStatusChoice, refusal: unknown): Promise<IssueStatusChoice | undefined> {
  if (!isRefused(refusal, 'SERVICE_REFUSED')) return undefined;
  const choices = await readJiraStatuses(call, issue, true).catch((): readonly IssueStatusChoice[] => []);
  return choices.find((choice) => choice.id === id && choice.fields.length > fields.length);
}

export const changeJiraStatus = (
  call: ProgramRpcCall, { key: issueKey }: JiraIssue, { id: transitionId, fields }: IssueStatusChoice, values: JiraFieldValues = {},
): Promise<unknown> => call('jira.issues.transition', { issueKey, transitionId, ...sentFields(fields, values) });

/**
 * `types` are those of the project; while they are missing, the service takes the preset one if none was chosen. Of what
 * is filled in, only what stands in `fields` belongs to this type.
 */
export function createJiraIssue(
  call: ProgramRpcCall,
  { project, title, type: chosen, parent, values = {} }: NewJiraIssue,
  types: JiraIssueTypes | undefined,
  fields: readonly JiraIssueField[] = [],
): Promise<JiraIssue> {
  const type = types && jiraTypeOf(types, chosen);
  const issueTypeId = type?.id ?? chosen;
  const parentKey = type?.isSubtask === false ? undefined : parent?.trim();
  return call('jira.issues.create', {
    projectKey: project.trim(),
    summary: title.trim(),
    ...(issueTypeId ? { issueTypeId } : {}),
    ...(parentKey ? { parentKey } : {}),
    ...sentFields(fields, values),
  }) as Promise<JiraIssue>;
}
