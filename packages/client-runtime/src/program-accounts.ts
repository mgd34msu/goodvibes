/** The accounts of the outside programs from a client: what is set for each, and which one a conversation can use. */
import {
  accountMarks,
  accountsOf,
  FIRST_ACCOUNT,
  isAccountOn,
  PROGRAM_NAMES,
  PUBLIC_AGENTS_URL,
  runningLine,
  sameAccount,
  sameProgram,
  type AccountChange,
  type AccountRef,
  type DriverId,
  type ProgramAccountList,
  type ProgramAccountSettings,
  type PublicAgent,
} from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';

/** A password manager may first ask to be unlocked. */
const ACCOUNTS_TIMEOUT_MS = 60_000;

/** `readAgain`: also try the references into a password manager that could not be read. */
export async function loadProgramAccounts(call: ProgramRpcCall, readAgain = false): Promise<ProgramAccountList> {
  return await call('drivers.accounts.list', readAgain ? { readAgain } : {}, { timeoutMs: ACCOUNTS_TIMEOUT_MS }) as ProgramAccountList;
}

function refParams({ driverId, acpAgentId, id }: AccountRef): Record<string, unknown> {
  return { driverId, ...(acpAgentId ? { acpAgentId } : {}), id };
}

export async function addProgramAccount(
  call: ProgramRpcCall,
  { driverId, acpAgentId }: Omit<AccountRef, 'id'>,
  change: AccountChange,
): Promise<ProgramAccountSettings> {
  return await call('drivers.accounts.add', { driverId, ...(acpAgentId ? { acpAgentId } : {}), change }) as ProgramAccountSettings;
}

export async function changeProgramAccount(call: ProgramRpcCall, account: AccountRef, change: AccountChange): Promise<ProgramAccountSettings> {
  return await call('drivers.accounts.change', { ...refParams(account), change }, { timeoutMs: ACCOUNTS_TIMEOUT_MS }) as ProgramAccountSettings;
}

export async function removeProgramAccount(call: ProgramRpcCall, account: AccountRef, signOut: boolean): Promise<void> {
  await call('drivers.accounts.remove', { ...refParams(account), signOut }, { timeoutMs: ACCOUNTS_TIMEOUT_MS });
}

export interface AccountRemoval {
  readonly title: string;
  readonly message: string;
  readonly confirm: string;
  /** Signing out ends the sign-in of this account and of no other one. */
  readonly canSignOut: boolean;
}

/** What is asked before an account goes. The first one of a program stays and gets its defaults back. */
export function accountRemoval(account: ProgramAccountSettings, accounts: readonly ProgramAccountSettings[]): AccountRemoval {
  if (account.id === FIRST_ACCOUNT) {
    return {
      title: `Reset ${account.name}?`,
      message: 'Its name, colour, settings, variables, stored keys and model list go back to the defaults. The sign-in and the conversations stay.',
      confirm: 'Reset',
      canSignOut: false,
    };
  }
  const canSignOut = account.folder !== undefined
    && !accounts.some((other) => sameProgram(other, account) && !sameAccount(other, account) && other.folder === account.folder);
  const folder = account.folder ? ` The folder ${account.folder} stays${canSignOut ? ', with the sign-in in it unless you also sign out' : ''}.` : '';
  return {
    title: `Remove ${account.name}?`,
    message: `${runningLine(account.running)} Its settings and stored keys are deleted. Its conversations stay, and another account can go on with them.${folder}`,
    confirm: 'Remove',
    canSignOut,
  };
}

// --- ACP agents --------------------------------------------------------------------------------------

export async function loadPublicAgents(call: ProgramRpcCall): Promise<readonly PublicAgent[]> {
  const { agents } = await call('acp.agents.public', {}, { timeoutMs: ACCOUNTS_TIMEOUT_MS }) as { agents: readonly PublicAgent[] };
  return agents;
}

/** Returns the id the agent is added under. */
export async function addPublicAgent(call: ProgramRpcCall, id: string): Promise<string> {
  await call('acp.agents.install', { registryUrl: PUBLIC_AGENTS_URL, agentId: id }, { timeoutMs: ACCOUNTS_TIMEOUT_MS });
  return id;
}

/** `args`: one argument per line, passed on as written. */
export async function addTypedAgent(
  call: ProgramRpcCall,
  typed: { readonly name: string; readonly command: string; readonly args: string },
  known: ReadonlySet<string>,
): Promise<string> {
  const name = typed.name.trim();
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'agent';
  let id = base;
  for (let count = 2; known.has(id); count += 1) id = `${base}-${count}`;
  const args = typed.args.split(/\r?\n/).filter((line) => line !== '');
  await call('acp.agents.install', { id, name, command: typed.command.trim(), args });
  return id;
}

// --- The account of a conversation -------------------------------------------------------------------

/** The conversation a client shows, as far as it decides on the account. */
export interface AccountConversation {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  /** Nothing for the program's first account. */
  readonly accountId?: string | undefined;
  readonly projectId?: string | undefined;
  /** Something was said in it already. */
  readonly hasBegun: boolean;
}

export interface AccountChoice {
  readonly account: ProgramAccountSettings;
  /** Two letters that tell it from the other accounts of the program. */
  readonly mark: string | undefined;
  readonly isCurrent: boolean;
  /** Why it cannot be used now. */
  readonly blocked?: string | undefined;
  /** What becomes of the conversation when it goes on with this account; nothing when it simply goes on. */
  readonly note?: string | undefined;
}

export function accountRefOf({ driverId, acpAgentId, accountId }: Omit<AccountConversation, 'hasBegun'>): AccountRef {
  return { driverId, ...(acpAgentId ? { acpAgentId } : {}), id: accountId ?? FIRST_ACCOUNT };
}

export function isSharingConversations(a: ProgramAccountSettings, b: ProgramAccountSettings | undefined): boolean {
  return a.conversations !== undefined && a.conversations === b?.conversations;
}

/** The accounts of the program a conversation is with. Those that can go on with it are in front. */
export function accountChoices(
  accounts: readonly ProgramAccountSettings[] | undefined,
  conversation: AccountConversation,
): readonly AccountChoice[] {
  const all = accountsOf(accounts, conversation.driverId, conversation.acpAgentId);
  const marks = accountMarks(all);
  const ref = accountRefOf(conversation);
  const current = all.find((account) => sameAccount(account, ref));
  const goesOn = (account: ProgramAccountSettings): boolean =>
    !conversation.hasBegun || account === current || isSharingConversations(account, current);
  const choices = all.map((account): AccountChoice => {
    const blocked = accountBlocked(account, conversation.projectId);
    return {
      account,
      mark: marks.get(account),
      isCurrent: account === current,
      ...(blocked ? { blocked } : {}),
      ...(goesOn(account)
        ? {}
        : { note: `${account.name} begins a new conversation of its own. What was said here goes along as text.` }),
    };
  });
  return [...choices.filter(({ note }) => note === undefined), ...choices.filter(({ note }) => note !== undefined)];
}

/** Whether there is an account to choose, so also when the one of the conversation is gone. */
export function hasAccountChoice(choices: readonly AccountChoice[]): boolean {
  return choices.some(({ isCurrent }) => !isCurrent);
}

function accountBlocked(account: ProgramAccountSettings, projectId: string | undefined): string | undefined {
  if (!account.isOn) return `${account.name} is off.`;
  if (!isAccountOn(account, projectId)) return `${account.name} is off in this project.`;
  return account.problem && `${account.name} cannot be used. ${account.problem}`;
}

/** Why the account of a conversation takes no message now; nothing while it does or is not known yet. */
export function accountTrouble(accounts: readonly ProgramAccountSettings[] | undefined, conversation: AccountConversation): string | undefined {
  if (accounts === undefined || conversation.driverId === 'native') return undefined;
  const account = accounts.find((known) => sameAccount(known, accountRefOf(conversation)));
  if (account) return accountBlocked(account, conversation.projectId);
  return conversation.accountId === undefined || conversation.accountId === FIRST_ACCOUNT
    ? undefined
    : `The ${PROGRAM_NAMES[conversation.driverId]} account of this conversation was removed.`;
}
