/** Signing in to the outside programs from a client: how an account stands, and how a sign-in goes on. */
import {
  isSignInOver,
  type ProgramAccountStatus,
  type ProgramRef,
  type ProgramServerChoice,
  type ProgramServerRef,
  type ProgramSignIn,
  type SignInAnswer,
} from '@goodvibes/contracts/programs';
import { programParams, type ProgramRpcCall } from './program-models.ts';

/** An ACP agent may take half a minute to say how it is signed in to. */
const PROGRAM_TIMEOUT_MS = 90_000;
const LOOK_EVERY_MS = 1_000;

export async function loadProgramAccount(call: ProgramRpcCall, program: ProgramRef): Promise<ProgramAccountStatus> {
  return await call('drivers.auth.status', programParams(program), { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramAccountStatus;
}

/** One that runs already for this program is joined. */
export async function startProgramSignIn(
  call: ProgramRpcCall,
  program: ProgramRef,
  options: { readonly method?: string | undefined; readonly remote: boolean },
): Promise<ProgramSignIn> {
  const { method, remote } = options;
  return await call(
    'drivers.auth.start',
    { ...programParams(program), remote, ...(method ? { method } : {}) },
    { timeoutMs: PROGRAM_TIMEOUT_MS },
  ) as ProgramSignIn;
}

/** To an MCP server of the program's own settings, in the conversation that said it needs a sign-in. */
export async function signInToProgramServer(
  call: ProgramRpcCall,
  sessionId: string,
  { driverId, name }: ProgramServerRef,
  remote: boolean,
): Promise<ProgramSignIn> {
  return await call('drivers.mcp.signIn', { driverId, server: name, sessionId, remote }, { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramSignIn;
}

export async function chooseForProgramServer(call: ProgramRpcCall, { driverId, name }: ProgramServerRef, choice: ProgramServerChoice): Promise<void> {
  await call('drivers.mcp.choose', { driverId, server: name, choice });
}

/** To an MCP server that GoodVibes connects itself. It goes on like the sign-in to a program. */
export async function signInToMcpServer(call: ProgramRpcCall, id: string, remote: boolean): Promise<ProgramSignIn> {
  return await call('mcp.servers.signIn', { id, remote }, { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramSignIn;
}

export async function signOutOfMcpServer(call: ProgramRpcCall, id: string): Promise<void> {
  await call('mcp.servers.signOut', { id }, { timeoutMs: PROGRAM_TIMEOUT_MS });
}

export async function answerProgramSignIn(call: ProgramRpcCall, id: string, answer: SignInAnswer): Promise<ProgramSignIn> {
  return await call('drivers.auth.answer', { id, answer }, { timeoutMs: PROGRAM_TIMEOUT_MS }) as ProgramSignIn;
}

export async function cancelProgramSignIn(call: ProgramRpcCall, id: string): Promise<void> {
  await call('drivers.auth.cancel', { id }, { timeoutMs: PROGRAM_TIMEOUT_MS });
}

export async function signOutOfProgram(call: ProgramRpcCall, program: ProgramRef): Promise<void> {
  await call('drivers.auth.logout', programParams(program),{ timeoutMs: PROGRAM_TIMEOUT_MS });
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
