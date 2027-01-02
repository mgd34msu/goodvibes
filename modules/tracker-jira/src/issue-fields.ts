/** What else an issue in Jira can hold besides its project, its type and its title, and what Jira needs there. */
import { firstChars } from '@goodvibes/contracts';
import { documentOfMarkdown, markupOfMarkdown } from './markdown.ts';

type Entry = Readonly<Record<string, unknown>>;

/**
 * What is entered: `words` are several with spaces between them, such as labels, and `names` several with commas.
 * `time` is a day with its time.
 */
export type JiraFieldKind = 'text' | 'long' | 'number' | 'date' | 'time' | 'choice' | 'choices' | 'words' | 'names' | 'person' | 'people';

export interface JiraIssueField {
  readonly id: string;
  readonly name: string;
  readonly kind: JiraFieldKind;
  /** Jira makes no issue and no step without it, and has nothing of its own to put there. */
  readonly isRequired: boolean;
  /** What can be chosen, for a `choice` or `choices`. */
  readonly options?: ReadonlyArray<{ readonly id: string; readonly name: string }> | undefined;
}

export interface KnownField extends JiraIssueField {
  /** What Jira is given for an option, by its ID. */
  readonly given: ReadonlyMap<string, Entry>;
  /** What the field holds, or each of several, in the words of Jira. */
  readonly holds: string;
  /** Jira's own name for a field that is there in every project. */
  readonly system: string;
  readonly isSprint: boolean;
}

/** Finds what Jira knows by a name and wants by its ID. */
export interface Lookups {
  readonly personCalled: (asked: string) => Promise<Entry>;
  readonly sprintCalled: (asked: string) => Promise<number>;
}

/** A new issue takes none, but each step in the workflow can. */
export const COMMENT = 'comment';
/** The ones a new issue has a place for already, and those that nothing can be entered for. */
const NOT_ENTERED: ReadonlySet<string> = new Set(['project', 'issuetype', 'summary', 'attachment', 'issuelinks', COMMENT, 'worklog']);
/** What Jira takes by its name. */
const HAS_NAME: ReadonlySet<string> = new Set(['group', 'component', 'version', 'priority', 'resolution', 'securitylevel']);

const isEntry = (value: unknown): value is Entry => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const entriesIn = (list: unknown): readonly Entry[] => (Array.isArray(list) ? list.filter(isEntry) : []);
const textOf = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const isCustom = ({ schema }: Entry, name: string): boolean => isEntry(schema) && textOf(schema['custom']).endsWith(`:${name}`);

/** The short name of an epic. On a server of one's own there is no epic without it. */
export const isEpicName = (row: Entry): boolean => isCustom(row, 'gh-epic-label');

/** What can be chosen. Below an option there can be others. */
function optionsIn(values: unknown): ReadonlyArray<{ readonly id: string; readonly name: string; readonly given: Entry }> {
  return entriesIn(values).filter((one) => one['disabled'] !== true && one['archived'] !== true).flatMap((one) => {
    const known = one['id'] === undefined ? '' : String(one['id']);
    const name = textOf(one['name']) || textOf(one['value']) || textOf(one['label']) || textOf(one['key']) || known;
    const given: Entry = known ? { id: known } : one['value'] === undefined ? { name } : { value: one['value'] };
    // Several are told apart by commas.
    const id = known || encodeURIComponent(name);
    return [
      { id, name, given },
      ...optionsIn(one['children']).map((child) => ({ id: `${id}/${child.id}`, name: `${name} › ${child.name}`, given: { ...given, child: child.given } })),
    ];
  });
}

function kindOf(row: Entry, isMany: boolean, holds: string, system: string, hasOptions: boolean): JiraFieldKind {
  // An issue goes into one sprint, although Jira calls it a list.
  if (isCustom(row, 'gh-sprint')) return 'text';
  if (hasOptions) return isMany ? 'choices' : 'choice';
  if (holds === 'user') return isMany ? 'people' : 'person';
  if (isMany) return holds === 'string' ? 'words' : 'names';
  if (holds === 'number' || holds === 'date') return holds;
  if (holds === 'datetime') return 'time';
  return isCustom(row, 'textarea') || system === 'description' || system === 'environment' || system === COMMENT ? 'long' : 'text';
}

/** `rows` are the fields of one type of issue, or of a step in the workflow of one, as Jira lists them. */
export function fieldsOf(rows: readonly Entry[], isOwnServer: boolean, isStep = false): readonly KnownField[] {
  return rows.flatMap((row): KnownField[] => {
    const id = textOf(row['fieldId']) || textOf(row['key']);
    const schema = isEntry(row['schema']) ? row['schema'] : {};
    const system = textOf(schema['system']);
    if (!id || (NOT_ENTERED.has(system || id) && !(isStep && id === COMMENT))) return [];
    const isMany = schema['type'] === 'array';
    const holds = textOf(isMany ? schema['items'] : schema['type']);
    const options = optionsIn(row['allowedValues']);
    // Jira puts the person who makes the issue there, and the title is the name of an epic too.
    const isFilledIn = row['hasDefaultValue'] === true || system === 'reporter' || (isOwnServer && isEpicName(row));
    const isRequired = row['required'] === true && !isFilledIn;
    const isSprint = isCustom(row, 'gh-sprint');
    // Jira and its extensions keep some for themselves, such as the rank of an issue.
    const isTheirs = (holds === 'any' || holds === 'json') && !isSprint && !isCustom(row, 'gh-epic-link');
    if (isTheirs && !isRequired) return [];
    return [{
      id,
      name: textOf(row['name']) || id,
      kind: kindOf(row, isMany, holds, system, options.length > 0),
      isRequired,
      ...(options.length > 0 ? { options: options.map((option) => ({ id: option.id, name: option.name })) } : {}),
      given: new Map(options.map((option) => [option.id, option.given])),
      holds,
      system,
      isSprint,
    }];
  });
}

/** How a text with several lines is written, and how Jira takes it. */
export interface TextKind {
  /** Version 2 of Jira's calls takes its own markup, and version 3, which only Atlassian has, a document. */
  readonly takesMarkup: boolean;
  /** Otherwise each sign in it stands for itself, or for what it means in the markup of Jira. */
  readonly isMarkdown: boolean;
}

/** A text with several lines as Jira takes it. */
export function longText(text: string, { takesMarkup, isMarkdown }: TextKind): string | Entry {
  if (isMarkdown) return takesMarkup ? markupOfMarkdown(text) : documentOfMarkdown(text);
  return takesMarkup ? text : {
    type: 'doc',
    version: 1,
    content: text.split(/\r?\n/).map((line) => (line === '' ? { type: 'paragraph' } : { type: 'paragraph', content: [{ type: 'text', text: line }] })),
  };
}

const quoted = (text: string): string => `"${firstChars(text, 120)}"`;

/** The options in a text with commas between them. An option whose name has a comma is found whole. */
function optionsNamed(text: string, options: NonNullable<JiraIssueField['options']>): readonly string[] {
  const known = options.flatMap(({ id, name }) => [id, name]).filter(Boolean).sort((a, b) => b.length - a.length);
  const named: string[] = [];
  let rest = text;
  while (rest !== '') {
    const whole = known.find((one) => rest.slice(0, one.length).toLowerCase() === one.toLowerCase() && /^\s*(?:,|$)/.test(rest.slice(one.length)));
    const length = whole?.length ?? (rest.includes(',') ? rest.indexOf(',') : rest.length);
    named.push(rest.slice(0, length).trim());
    rest = rest.slice(length).replace(/^[\s,]+/, '');
  }
  return named.filter(Boolean);
}

/** What Jira is given for the text that was entered. */
export async function valueOf(
  { name, kind, options = [], given, holds, system, isSprint }: KnownField,
  entered: string,
  textKind: TextKind,
  { personCalled, sprintCalled }: Lookups,
): Promise<unknown> {
  const text = entered.trim();
  const listed = text.split(',').map((one) => one.trim()).filter(Boolean);
  const chosen = (asked: string): Entry => {
    const option = given.get(asked) ?? given.get(options.find((one) => one.name.toLowerCase() === asked.toLowerCase())?.id ?? '');
    if (option) return option;
    throw new Error(`"${name}" in Jira can't be ${quoted(asked)}. It can be: ${firstChars(options.map((one) => one.name).join('; '), 1_000)}.`);
  };
  const named = (asked: string): unknown => (HAS_NAME.has(holds) ? { name: asked } : holds === 'option' ? { value: asked } : asked);
  switch (kind) {
    case 'choice': return chosen(text);
    case 'choices': return optionsNamed(text, options).map(chosen);
    case 'words': return text.split(/[\s,]+/).filter(Boolean);
    case 'names': return listed.map(named);
    case 'person': return personCalled(text);
    case 'people': return Promise.all(listed.map(personCalled));
    case 'number': {
      // As 1,000 the comma stands between thousands, as 1,5 or 0,125 before the decimals.
      const number = Number(/^[+-]?[1-9]\d{0,2}(?:,\d{3})+(?:\.\d*)?$/.test(text) ? text.replaceAll(',', '') : text.replace(',', '.'));
      if (!Number.isFinite(number)) throw new Error(`"${name}" in Jira is a number, and ${quoted(text)} is none.`);
      return number;
    }
    case 'date': {
      if (!/^\d{4}-\d\d-\d\d$/.test(text)) throw new Error(`"${name}" in Jira is a day. Write it like 2026-12-31.`);
      return text;
    }
    case 'time': {
      const at = Date.parse(text);
      if (Number.isNaN(at)) throw new Error(`"${name}" in Jira is a day with its time. Write it like 2026-12-31 14:30.`);
      return new Date(at).toISOString().replace('Z', '+0000');
    }
    case 'long': return longText(entered, textKind);
    case 'text': {
      if (isSprint) return sprintCalled(text);
      if (system === 'parent') return { key: text.toUpperCase() };
      return holds === 'timetracking' ? { originalEstimate: text } : named(text);
    }
  }
}
