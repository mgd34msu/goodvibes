/** What an issue in Jira can be, such as a task or a bug. Each project has types of its own, often in the language of its people. */
import { firstChars } from '@goodvibes/contracts';

export interface JiraIssueType {
  readonly id: string;
  readonly name: string;
  /** It belongs to another issue, and Jira makes none without that. */
  readonly isSubtask: boolean;
}

interface KnownType extends JiraIssueType {
  /** What it is called in English, where Jira tells that. */
  readonly englishName: string;
  /** One that is neither above other issues, as an epic is, nor below them. */
  readonly isOrdinary: boolean;
}

/** The types of a project, never none. */
export type KnownTypes = readonly [KnownType, ...KnownType[]];

const isSame = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

const called = (types: readonly KnownType[], asked: string): KnownType | undefined =>
  types.find(({ name }) => isSame(name, asked)) ?? types.find(({ englishName }) => isSame(englishName, asked));

/** `rows` are the types as Jira lists them. */
export function issueTypesOf(rows: ReadonlyArray<Readonly<Record<string, unknown>>>, projectKey: string): KnownTypes {
  const [first, ...others] = rows.map((row): KnownType => {
    const name = String(row['name'] ?? '');
    const isSubtask = row['subtask'] === true;
    return {
      id: String(row['id'] ?? ''),
      name,
      isSubtask,
      englishName: String(row['untranslatedName'] ?? name),
      // A Jira on a server of one's own doesn't tell the level.
      isOrdinary: !isSubtask && Number(row['hierarchyLevel'] ?? 0) === 0,
    };
  });
  if (!first) throw new Error(`Jira offers no type of issue for the project ${projectKey}. Check its key, and whether your account there may add issues to it.`);
  return [first, ...others];
}

/** What an issue becomes when nobody chooses: a task where the project has that, otherwise its first ordinary type. */
export function presetOf(types: KnownTypes): KnownType {
  const ordinary = types.filter(({ isOrdinary }) => isOrdinary);
  return called(ordinary, 'Task') ?? ordinary[0] ?? types.find(({ isSubtask }) => !isSubtask) ?? types[0];
}

export function typeCalled(types: KnownTypes, asked: string, projectKey: string): KnownType {
  const type = called(types, asked);
  if (type) return type;
  throw new Error(`The project ${projectKey} in Jira has no type "${firstChars(asked.trim(), 120)}". It has: ${types.map(({ name }) => name).join(', ')}.`);
}
