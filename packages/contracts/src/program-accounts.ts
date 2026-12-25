/**
 * The accounts of the outside programs as the service and its clients see them. What can be set for each
 * is in `account-fields.ts`.
 * Without zod, like the rest of what the web app takes from `programs.ts`.
 */
import { thinkingOption } from './model-options.ts';
import { programKey, type DriverId, type ProgramModel } from './programs.ts';

/** The account a program has without being added. */
export const FIRST_ACCOUNT = 'default';

export const MAX_ACCOUNT_NAME_CHARS = 64;
export const MAX_ACCOUNT_VARIABLES = 64;
export const MAX_OWN_MODELS = 100;

export interface AccountRef {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  /** `default` for the first one. */
  readonly id: string;
}

export interface AccountVariable {
  readonly name: string;
  readonly isSecret: boolean;
  /** Missing for a secret, except where it is a reference into a password manager. */
  readonly value?: string | undefined;
  /** GoodVibes keeps a value it does not show. */
  readonly isStored?: boolean | undefined;
}

/** A model the program does not list. */
export interface OwnModel {
  readonly id: string;
  readonly name?: string | undefined;
  /** The thinking levels it takes, from the least to the most. */
  readonly thinking?: readonly string[] | undefined;
}

export interface AccountModels {
  readonly own?: readonly OwnModel[] | undefined;
  readonly hidden?: readonly string[] | undefined;
  readonly favourites?: readonly string[] | undefined;
  /** The models the user has moved, in their order; the others follow as the program lists them. */
  readonly order?: readonly string[] | undefined;
}

/** An account as a client sees it. */
export interface ProgramAccountSettings extends AccountRef {
  readonly name: string;
  readonly color?: string | undefined;
  readonly isOn: boolean;
  /** New conversations with the program begin with it. */
  readonly isInUse?: boolean | undefined;
  /** Projects in which it is always on or always off, by their id. */
  readonly projects?: Readonly<Record<string, boolean>> | undefined;
  readonly fields: Readonly<Record<string, string>>;
  /** The secret fields that have a value. */
  readonly storedFields: readonly string[];
  readonly variables: readonly AccountVariable[];
  readonly models: AccountModels;
  /** Why it cannot be used, although it is on. */
  readonly problem?: string | undefined;
  /** A password manager did not give a value: it may once it is unlocked. */
  readonly canReadAgain?: boolean | undefined;
  /** Something that works, but not as the user may expect. */
  readonly warning?: string | undefined;
  /** Where the program keeps the sign-in of the account. */
  readonly folder?: string | undefined;
  /** Where its conversations lie, for a program whose accounts can share them. */
  readonly conversations?: string | undefined;
  /** Conversations in which its program runs now. */
  readonly running: number;
}

export interface ProgramAccountList {
  readonly accounts: readonly ProgramAccountSettings[];
  /** The name of the computer the programs run on. */
  readonly machine: string;
  /** At how many tokens each Claude Code account shortens a conversation now; an account that leaves it to Claude Code is missing. */
  readonly shortening: Readonly<Record<string, number | 'off'>>;
}

/** The list the makers of ACP keep of the agents that speak it. */
export const PUBLIC_AGENTS_URL = 'https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json';

export interface PublicAgent {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  /** How it would be started; nothing when GoodVibes cannot add it. */
  readonly command?: string | undefined;
  /** Why it cannot be added from the list. */
  readonly note?: string | undefined;
}

/** What a client changes. Everything left out stays as it is. */
export interface AccountChange {
  readonly name?: string | undefined;
  /** `null` takes the colour away. */
  readonly color?: string | null | undefined;
  readonly isOn?: boolean | undefined;
  /** `isOn: null` lets the project follow the account again. */
  readonly project?: { readonly id: string; readonly isOn: boolean | null } | undefined;
  /** `null` or an empty text empties a field, and deletes a stored secret. */
  readonly fields?: Readonly<Record<string, string | null>> | undefined;
  readonly variables?: readonly VariableChange[] | undefined;
  readonly models?: AccountModels | undefined;
}

export interface VariableChange {
  readonly name: string;
  /** `null` removes the variable. Without it a stored value stays. */
  readonly value?: string | null | undefined;
  readonly isSecret?: boolean | undefined;
}

export function sameProgram(a: Omit<AccountRef, 'id'>, b: Omit<AccountRef, 'id'>): boolean {
  return programKey(a.driverId, a.acpAgentId) === programKey(b.driverId, b.acpAgentId);
}

export function sameAccount(a: AccountRef, b: AccountRef): boolean {
  return sameProgram(a, b) && a.id === b.id;
}

/** The accounts of one program, the first one in front. */
export function accountsOf(
  accounts: readonly ProgramAccountSettings[] | undefined,
  driverId: DriverId,
  acpAgentId?: string,
): readonly ProgramAccountSettings[] {
  return (accounts ?? []).filter((account) => sameProgram(account, { driverId, acpAgentId }));
}

export function isAccountOn(account: Pick<ProgramAccountSettings, 'isOn' | 'projects'>, projectId: string | undefined): boolean {
  if (!account.isOn) return false;
  return (projectId === undefined ? undefined : account.projects?.[projectId]) ?? true;
}

/**
 * Two letters for each account, different from those of the other accounts of its program. A program with
 * only one account needs none.
 */
export function accountMarks(accounts: readonly ProgramAccountSettings[]): ReadonlyMap<ProgramAccountSettings, string> {
  const marks = new Map<ProgramAccountSettings, string>();
  if (accounts.length < 2) return marks;
  const taken = new Set<string>();
  for (const account of accounts) {
    const words = account.name.match(/[\p{L}\p{N}]+/gu) ?? ['?'];
    const letters = [...words.join('')];
    const first = letters[0] ?? '?';
    const candidates = [
      ...(words[1] ? [first + [...words[1]].slice(0, 1).join('')] : []),
      ...letters.slice(1).map((letter) => first + letter),
      ...Array.from({ length: 9 }, (_, at) => `${first}${at + 1}`),
      ...Array.from({ length: 90 }, (_, at) => String(at + 10)),
    ].map((mark) => mark.toUpperCase());
    const mark = candidates.find((candidate) => candidate.length > 1 && !taken.has(candidate)) ?? first.toUpperCase();
    taken.add(mark);
    marks.set(account, mark);
  }
  return marks;
}

/** What "remove" and "off" say before they happen. */
export function runningLine(running: number): string {
  if (running === 0) return 'No conversation runs on it now.';
  return running === 1
    ? 'One conversation runs on it now. It is stopped.'
    : `${running} conversations run on it now. They are stopped.`;
}

/** The order that moves a model one place up or down in a list as `arrangeModels` gives it; nothing at the end of its part. */
export function movedOrder(arranged: readonly ProgramModel[], wanted: AccountModels, id: string, by: -1 | 1): readonly string[] | undefined {
  const ids = arranged.map((model) => model.id);
  const from = ids.indexOf(id);
  const to = from + by;
  const other = ids[to];
  const isFavourite = (model: string): boolean => wanted.favourites?.includes(model) === true;
  if (from < 0 || other === undefined || isFavourite(other) !== isFavourite(id)) return undefined;
  ids[from] = other;
  ids[to] = id;
  const last = Math.max(from, to, ...(wanted.order ?? []).map((ordered) => ids.indexOf(ordered)));
  return ids.slice(0, last + 1);
}

/** Thinking levels as they are typed: separated by commas or blanks. */
export function typedLevels(text: string): readonly string[] {
  return [...new Set(text.split(/[\s,]+/).filter(Boolean))];
}

/** A program's own list with the user's models, without the hidden ones, favourites first. */
export function arrangeModels(
  models: readonly ProgramModel[],
  wanted: AccountModels,
  keepHidden = false,
): readonly ProgramModel[] {
  const listed = new Set(models.map(({ id }) => id));
  const own = (wanted.own ?? []).filter(({ id }) => !listed.has(id)).map(({ id, name, thinking }): ProgramModel => ({
    id,
    displayName: name ?? id,
    options: thinkingOption(thinking ?? []),
  }));
  const order = new Map((wanted.order ?? []).map((id, at) => [id, at]));
  const favourites = new Set(wanted.favourites);
  const rank = ({ id }: ProgramModel): number => order.get(id) ?? order.size;
  const inOrder = [...models, ...own]
    .filter(({ id }) => keepHidden || !wanted.hidden?.includes(id))
    .sort((a, b) => rank(a) - rank(b));
  return [...inOrder.filter(({ id }) => favourites.has(id)), ...inOrder.filter(({ id }) => !favourites.has(id))];
}
