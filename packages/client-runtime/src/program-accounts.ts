/** The accounts of the outside programs from a client: what is set for each, and why one takes no message. */
import {
  isAccountOn,
  isAgentGone,
  noAgentHere,
  PUBLIC_AGENTS_URL,
  sameProgram,
  type AccountChange,
  type ProgramAccountList,
  type ProgramAccountSettings,
  type ProgramRef,
  type PublicAgent,
} from '@goodvibes/contracts/programs';
import { programParams, type ProgramRpcCall } from './program-models.ts';

/** `readAgain`: also try the references into a password manager that could not be read. */
export async function loadProgramAccounts(call: ProgramRpcCall, readAgain = false): Promise<ProgramAccountList> {
  return await call('drivers.accounts.list', readAgain ? { readAgain } : {}) as ProgramAccountList;
}

export async function changeProgramAccount(call: ProgramRpcCall, program: ProgramRef, change: AccountChange): Promise<ProgramAccountSettings> {
  return await call('drivers.accounts.change', { ...programParams(program), change }) as ProgramAccountSettings;
}

/** What is said once a change is saved. `account` is what the service made of it. */
export function accountSavedLine({ name, isOn, problem }: ProgramAccountSettings): string {
  return isOn && problem ? `Saved. ${name} cannot be used. ${problem}` : `Saved. It counts from the next message with ${name}.`;
}

export async function resetProgramAccount(call: ProgramRpcCall, program: ProgramRef): Promise<void> {
  await call('drivers.accounts.reset', programParams(program));
}

/** What is said before everything that was set goes. */
export const ACCOUNT_RESET_NOTE = 'Its name, settings, variables, stored keys and model list go back to the defaults. The sign-in and the conversations stay.';

// --- ACP agents --------------------------------------------------------------------------------------

export async function loadPublicAgents(call: ProgramRpcCall): Promise<readonly PublicAgent[]> {
  const { agents } = await call('acp.agents.public', {}) as { agents: readonly PublicAgent[] };
  return agents;
}

/** The ids of the agents that were added here. Those GoodVibes brings along can't be removed. */
export async function loadAddedAgents(call: ProgramRpcCall): Promise<ReadonlySet<string>> {
  const { agents } = await call('acp.agents.list', {}) as { agents: ReadonlyArray<{ readonly id: string; readonly source: string }> };
  return new Set(agents.filter(({ source }) => source !== 'first-party').map(({ id }) => id));
}

/** Stands with the button that removes an added agent. */
export const AGENT_REMOVE_NOTE = 'Its settings and stored keys go too';

/** Returns the id the agent is added under. */
export async function addPublicAgent(call: ProgramRpcCall, id: string): Promise<string> {
  await call('acp.agents.install', { registryUrl: PUBLIC_AGENTS_URL, agentId: id });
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

/** Why the program of a conversation takes no message now; nothing while it does or is not known yet. */
export function accountTrouble(
  accounts: readonly ProgramAccountSettings[] | undefined,
  program: ProgramRef,
  projectId: string | undefined,
): string | undefined {
  const account = accounts?.find((known) => sameProgram(known, program));
  if (!account) return accounts && program.acpAgentId && isAgentGone(program, accounts) ? noAgentHere(program.acpAgentId) : undefined;
  if (!account.isOn) return `${account.name} is off.`;
  if (!isAccountOn(account, projectId)) return `${account.name} is off in this project.`;
  return account.problem && `${account.name} cannot be used. ${account.problem}`;
}
