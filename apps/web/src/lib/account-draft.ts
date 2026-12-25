/** What is typed on the page of an account and not saved yet. Only what was touched is in it. */
import {
  accountColorProblem,
  accountFields,
  accountNameProblem,
  fieldProblem,
  shownFields,
  variableNameProblem,
  type AccountChange,
  type AccountField,
  type AccountRef,
  type AccountVariable,
  type ProgramAccountSettings,
  type VariableChange,
} from '@goodvibes/contracts/programs';

export interface VariableEdit {
  readonly value?: string | undefined;
  readonly isSecret?: boolean | undefined;
  readonly isRemoved?: boolean | undefined;
}

export interface NewVariable {
  readonly key: number;
  readonly name: string;
  readonly value: string;
  readonly isSecret: boolean;
}

export interface AccountDraft {
  readonly name?: string | undefined;
  readonly color?: string | null | undefined;
  /** `null` deletes a stored secret. */
  readonly fields: Readonly<Record<string, string | null>>;
  readonly variables: Readonly<Record<string, VariableEdit>>;
  readonly added: readonly NewVariable[];
}

export const EMPTY_DRAFT: AccountDraft = { fields: {}, variables: {}, added: [] };

type DraftedAccount = AccountRef & Pick<ProgramAccountSettings, 'name' | 'color' | 'fields' | 'storedFields' | 'variables'>;

export function draftedFields(account: DraftedAccount, { fields }: AccountDraft): readonly AccountField[] {
  return shownFields(account, { ...account.fields, ...withoutNull(fields) });
}

function withoutNull(fields: AccountDraft['fields']): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(fields).map(([id, value]) => [id, value ?? '']));
}

function variableChange(known: AccountVariable, { value, isSecret, isRemoved }: VariableEdit): VariableChange | undefined {
  const { name } = known;
  if (isRemoved) return { name, value: null };
  // An empty box over a stored value means that it stays.
  if (known.isStored) return value ? { name, value } : undefined;
  const isSame = (value ?? known.value) === known.value && (isSecret ?? known.isSecret) === known.isSecret;
  return isSame ? undefined : { name, value: value ?? known.value ?? null, isSecret: isSecret ?? known.isSecret };
}

/** What to send for it; nothing when all is as it was. */
export function draftChange(account: DraftedAccount, draft: AccountDraft): AccountChange | undefined {
  const { name, color, added } = draft;
  const known = accountFields(account);
  const fields = Object.entries(draft.fields).filter(([id, value]) => {
    const isStored = account.storedFields.includes(id);
    if (known.find((field) => field.id === id)?.kind === 'secret' && isStored) return value !== '';
    return (value ?? '') !== (account.fields[id] ?? '');
  });
  const variables = [
    ...account.variables.flatMap((variable) => variableChange(variable, draft.variables[variable.name] ?? {}) ?? []),
    ...added.filter(({ name: typed, value }) => typed.trim() || value).map(({ name: typed, value, isSecret }) => ({ name: typed.trim(), value, isSecret })),
  ];
  const change: AccountChange = {
    ...(name !== undefined && name.trim() !== account.name ? { name: name.trim() } : {}),
    ...(color !== undefined && (color ?? undefined) !== account.color ? { color } : {}),
    ...(fields.length > 0 ? { fields: Object.fromEntries(fields) } : {}),
    ...(variables.length > 0 ? { variables } : {}),
  };
  return Object.keys(change).length > 0 ? change : undefined;
}

export interface DraftProblems {
  readonly name?: string | undefined;
  readonly color?: string | undefined;
  /** By the id of the field. */
  readonly fields: Readonly<Record<string, string>>;
  /** By the key of the new row. */
  readonly added: ReadonlyMap<number, string>;
  readonly hasAny: boolean;
}

export function draftProblems(account: DraftedAccount, draft: AccountDraft, others: readonly ProgramAccountSettings[]): DraftProblems {
  const name = draft.name === undefined ? undefined : accountNameProblem(account, draft.name, others);
  const color = draft.color ? accountColorProblem(draft.color) : undefined;
  const fields = Object.fromEntries(draftedFields(account, draft).flatMap((field) => {
    const typed = draft.fields[field.id];
    const problem = typed ? fieldProblem(account.driverId, field, typed) : undefined;
    return problem ? [[field.id, problem]] : [];
  }));
  const added = new Map<number, string>();
  const taken = new Set(account.variables.filter((variable) => !draft.variables[variable.name]?.isRemoved).map((variable) => variable.name));
  for (const row of draft.added) {
    const typed = row.name.trim();
    if (!typed && !row.value) continue;
    const problem = variableNameProblem(typed)
      ?? (taken.has(typed) ? `${typed} is there already.` : row.value ? undefined : `Type the value of ${typed}.`);
    if (problem) added.set(row.key, problem);
    taken.add(typed);
  }
  return { name, color, fields, added, hasAny: Boolean(name || color) || Object.keys(fields).length > 0 || added.size > 0 };
}
