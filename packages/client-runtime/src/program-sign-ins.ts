/** Signing in to the outside programs from a client: how an account stands, and how a sign-in goes on. */
import {
  isSignInOver,
  programKey,
  type DriverId,
  type ProgramAccountStatus,
  type ProgramServerChoice,
  type ProgramServerRef,
  type ProgramSignIn,
  type SignInAnswer,
} from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';

/** An ACP agent may take half a minute to say how it is signed in to. */
const PROGRAM_TIMEOUT_MS = 90_000;
const LOOK_EVERY_MS = 1_000;

/** The account of a program, and for ACP of one agent. */
export interface ProgramAccountRef {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  readonly profileId?: string | undefined;
}

function accountParams({ driverId, acpAgentId, profileId }: ProgramAccountRef): Record<string, unknown> {
  return { driverId, ...(acpAgentId ? { acpAgentId } : {}), ...(profileId ? { profileId } : {}) };
}

/** The outside programs whose account a client shows; whether one is installed shows with its account. */
export async function listProgramAccounts(call: ProgramRpcCall, drivers: readonly { readonly id: DriverId }[]): Promise<readonly ProgramAccountRef[]> {
  const programs = drivers.filter(({ id }) => id !== 'native' && id !== 'acp').map(({ id }): ProgramAccountRef => ({ driverId: id }));
  const { agents } = await call('acp.agents.list', {}) as { agents: readonly { readonly id: string }[] };
  return [...programs, ...agents.map(({ id }): ProgramAccountRef => ({ driverId: 'acp', acpAgentId: id }))];
}

export function programAccountKey({ driverId, acpAgentId }: ProgramAccountRef): string {
  return programKey(driverId, acpAgentId);
}

export async function loadProgramAccount(call: ProgramRpcCall, account: ProgramAccountRef): Promise<ProgramAccountStatus> {
  return await call('drivers.auth.status', accountParams(account), { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramAccountStatus;
}

/** One that runs already for this account is joined. */
export async function startProgramSignIn(
  call: ProgramRpcCall,
  account: ProgramAccountRef,
  options: { readonly method?: string | undefined; readonly remote: boolean },
): Promise<ProgramSignIn> {
  const { method, remote } = options;
  return await call(
    'drivers.auth.start',
    { ...accountParams(account), remote, ...(method ? { method } : {}) },
    { timeoutMs: PROGRAM_TIMEOUT_MS },
  ) as ProgramSignIn;
}

function serverParams({ driverId, profileId, name }: ProgramServerRef): Record<string, unknown> {
  return { driverId, ...(profileId ? { profileId } : {}), server: name };
}

/** To an MCP server of the program's own settings, in the conversation that said it needs a sign-in. */
export async function signInToProgramServer(
  call: ProgramRpcCall,
  sessionId: string,
  server: ProgramServerRef,
  remote: boolean,
): Promise<ProgramSignIn> {
  return await call('drivers.mcp.signIn', { ...serverParams(server), sessionId, remote }, { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramSignIn;
}

export async function chooseForProgramServer(call: ProgramRpcCall, server: ProgramServerRef, choice: ProgramServerChoice): Promise<void> {
  await call('drivers.mcp.choose', { ...serverParams(server), choice });
}

export async function answerProgramSignIn(call: ProgramRpcCall, id: string, answer: SignInAnswer): Promise<ProgramSignIn> {
  return await call('drivers.auth.answer', { id, answer }, { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramSignIn;
}

export async function cancelProgramSignIn(call: ProgramRpcCall, id: string): Promise<void> {
  await call('drivers.auth.cancel', { id }, { timeoutMs: PROGRAM_TIMEOUT_MS });
}

export async function signOutOfProgram(call: ProgramRpcCall, account: ProgramAccountRef): Promise<void> {
  await call('drivers.auth.logout', accountParams(account), { timeoutMs: PROGRAM_TIMEOUT_MS });
}

/** Hands over each new state of a sign-in until it is over, and returns the last one. */
export async function followProgramSignIn(
  call: ProgramRpcCall,
  begun: ProgramSignIn,
  onSignIn: (signIn: ProgramSignIn) => void,
  isGone: () => boolean = () => false,
): Promise<ProgramSignIn | undefined> {
  let signIn = begun;
  onSignIn(signIn);
  while (!isSignInOver(signIn)) {
    await new Promise((resolve) => setTimeout(resolve, LOOK_EVERY_MS));
    if (isGone()) return undefined;
    // A connection that is away for a moment does not end the sign-in.
    const answer = await call('drivers.auth.flow', { id: signIn.id }).catch(() => undefined) as { signIn: ProgramSignIn | null } | undefined;
    if (isGone()) return undefined;
    if (!answer) continue;
    if (!answer.signIn) return undefined;
    signIn = answer.signIn;
    onSignIn(signIn);
  }
  return signIn;
}
