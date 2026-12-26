/** What is typed on the page of a program and not saved yet. Only what was touched is in it. */
import {
  accountFields,
  accountNameProblem,
  fieldProblem,
  shownFields,
  variableNameProblem,
  type AccountChange,
  type AccountField,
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
  /** `null` deletes a stored secret. */
  readonly fields: Readonly<Record<string, string | null>>;
  readonly variables: Readonly<Record<string, VariableEdit>>;
  readonly added: readonly NewVariable[];
}

export const EMPTY_DRAFT: AccountDraft = { fields: {}, variables: {}, added: [] };

/** What is left to save once `saved` is: what was typed while it was on its way. */
export function draftAfter(now: AccountDraft, saved: AccountDraft): AccountDraft {
  const changed = <T,>(all: Readonly<Record<string, T>>, before: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
    Object.fromEntries(Object.entries(all).filter(([id, value]) => value !== before[id]));
  const variables = { ...changed(now.variables, saved.variables) };
  const added = now.added.filter((row) => {
    const before = saved.added.find(({ key }) => key === row.key);
    if (!before) return true;
    // A row that was saved is one of the known variables now.
    if (row !== before && row.name.trim() === before.name.trim()) variables[row.name.trim()] = { value: row.value, isSecret: row.isSecret };
    return row.name.trim() !== before.name.trim();
  });
  return {
    ...(now.name !== saved.name ? { name: now.name } : {}),
    fields: changed(now.fields, saved.fields),
    variables,
    added,
  };
}

export function draftedFields(account: ProgramAccountSettings, { fields }: AccountDraft): readonly AccountField[] {
  return shownFields(account.driverId, { ...account.fields, ...withoutNull(fields) });
}

function withoutNull(fields: AccountDraft['fields']): Readonly<Record<string, string>> {
  return Object.fromEntries(Object.entries(fields).map(([id, value]) => [id, value ?? '']));
}

function variableChange(known: AccountVariable, { value, isSecret, isRemoved }: VariableEdit): VariableChange | undefined {
  const { name } = known;
  if (isRemoved) return { name, value: null };
  // An empty box over a stored value means that it stays.
  if (known.isStored) return value ? { name, value } : undefined;
  // One that was entered for another address or program may be the right one for this too.
  const isSame = (value ?? known.value) === known.value && !(known.isForOther && value) && (isSecret ?? known.isSecret) === known.isSecret;
  return isSame ? undefined : { name, ...(value === undefined ? {} : { value }), isSecret: isSecret ?? known.isSecret };
}

/** What to send for it; nothing when all is as it was. */
export function draftChange(account: ProgramAccountSettings, draft: AccountDraft): AccountChange | undefined {
  const { name, added } = draft;
  const known = accountFields(account.driverId);
  const fields = Object.entries(draft.fields).filter(([id, value]) => {
    const isStored = account.storedFields.includes(id);
    if (known.find((field) => field.id === id)?.kind === 'secret' && isStored) return value !== '';
    return (value ?? '') !== (account.fields[id] ?? '') || Boolean(value && account.fieldsForOther?.includes(id));
  });
  const variables = [
    ...account.variables.flatMap((variable) => variableChange(variable, draft.variables[variable.name] ?? {}) ?? []),
    ...added.filter(({ name: typed, value }) => typed.trim() || value).map(({ name: typed, value, isSecret }) => ({ name: typed.trim(), value, isSecret })),
  ];
  const change: AccountChange = {
    ...(name !== undefined && name.trim() !== account.name ? { name: name.trim() } : {}),
    ...(fields.length > 0 ? { fields: Object.fromEntries(fields) } : {}),
    ...(variables.length > 0 ? { variables } : {}),
  };
  return Object.keys(change).length > 0 ? change : undefined;
}

export interface DraftProblems {
  readonly name?: string | undefined;
  /** By the id of the field. */
  readonly fields: Readonly<Record<string, string>>;
  /** By the key of the new row. */
  readonly added: ReadonlyMap<number, string>;
  readonly hasAny: boolean;
}

export function draftProblems(account: ProgramAccountSettings, draft: AccountDraft): DraftProblems {
  const name = draft.name === undefined ? undefined : accountNameProblem(draft.name);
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
  return { name, fields, added, hasAny: name !== undefined || Object.keys(fields).length > 0 || added.size > 0 };
}
