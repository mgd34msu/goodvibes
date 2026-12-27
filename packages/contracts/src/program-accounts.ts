/**
 * The account each outside program has, as the service and its clients see it. What can be set for it is
 * in `account-fields.ts`.
 * Without zod, like the rest of what the web app takes from `programs.ts`.
 */
import { thinkingOption } from './model-options.ts';
import { programKey, type DriverId, type ProgramModel } from './programs.ts';

export const MAX_ACCOUNT_NAME_CHARS = 64;
export const MAX_ACCOUNT_VARIABLES = 64;
export const MAX_OWN_MODELS = 100;

/** A program, and for ACP which agent. It has one account. */
export interface ProgramRef {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
}

export interface AccountVariable {
  readonly name: string;
  readonly isSecret: boolean;
  /** Missing for a secret, except where it is a reference into a password manager. */
  readonly value?: string | undefined;
  /** GoodVibes keeps a value it does not show. */
  readonly isStored?: boolean | undefined;
  /** It was entered for another address or program, and isn't given to this one: see `SAVED_FOR_OTHER`. */
  readonly isForOther?: boolean | undefined;
}

/** What stands beside a secret that isn't used until it is entered again. */
export const SAVED_FOR_OTHER = 'It was saved for another address or program. Enter it again.';

/** The same as the reason why the program cannot be used. */
export function savedForOther(names: readonly string[]): string {
  const all = names.map((name) => `"${name}"`);
  return all.length === 1
    ? `${all.join()} was saved for another address or program. Enter it again.`
    : `${all.slice(0, -1).join(', ')} and ${all.at(-1)} were saved for another address or program. Enter them again.`;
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

/** The account of a program as a client sees it. */
export interface ProgramAccountSettings extends ProgramRef {
  readonly name: string;
  readonly isOn: boolean;
  /** Projects in which it is always on or always off, by their id. */
  readonly projects?: Readonly<Record<string, boolean>> | undefined;
  readonly fields: Readonly<Record<string, string>>;
  /** The secret fields that have a value. */
  readonly storedFields: readonly string[];
  /** The secret fields that were entered for another address or program, as `isForOther` of a variable. */
  readonly fieldsForOther?: readonly string[] | undefined;
  readonly variables: readonly AccountVariable[];
  readonly models: AccountModels;
  /** Why it cannot be used, although it is on. */
  readonly problem?: string | undefined;
  /** A password manager did not give a value: it may once it is unlocked. */
  readonly canReadAgain?: boolean | undefined;
  /** Conversations in which its program runs now. */
  readonly running: number;
}

export interface ProgramAccountList {
  readonly accounts: readonly ProgramAccountSettings[];
  /** The name of the computer the programs run on. */
  readonly machine: string;
  /** At how many tokens Claude Code shortens a conversation now; missing where that is left to Claude Code. */
  readonly shortening?: number | 'off' | undefined;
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

/** The program of a chat is an ACP agent that was removed, or never was here. */
export const noAgentHere = (agent: string): string => `The ACP agent "${agent}" is not set up here.`;

/** The same for a message that such an agent was to answer. */
export const noAgentFor = (agent: string): string => `${noAgentHere(agent)} Choose another program for this chat, or add the agent under Settings → Providers.`;

/** The same in the settings opened from its chat. */
export const agentToAddAgain = (agent: string): string => `${noAgentHere(agent)} Add it again, or choose another program for the chat.`;

export const saysNoAgent = (text: string): boolean => /^The ACP agent "[^"\n]{1,100}" is not set up here\. /.test(text);

/** The agent is none of those there are. They have small letters only, also where a chat names one otherwise. */
export function isAgentGone({ driverId, acpAgentId }: ProgramRef, accounts: readonly ProgramRef[]): boolean {
  return driverId === 'acp' && acpAgentId !== undefined && !accounts.some((account) => account.acpAgentId === acpAgentId.toLowerCase());
}

export function sameProgram(a: ProgramRef, b: ProgramRef): boolean {
  return programKey(a.driverId, a.acpAgentId) === programKey(b.driverId, b.acpAgentId);
}

export function isAccountOn(account: Pick<ProgramAccountSettings, 'isOn' | 'projects'>, projectId: string | undefined): boolean {
  if (!account.isOn) return false;
  return (projectId === undefined ? undefined : account.projects?.[projectId]) ?? true;
}

/** What "off" says before it happens. */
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
