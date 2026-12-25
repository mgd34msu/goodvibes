/** `/login <program>` where there is no screen: starts the sign-in and says what to do in the browser. */
import {
  cancelProgramSignIn,
  followProgramSignIn,
  listProgramAccounts,
  loadProgramAccount,
  startProgramSignIn,
  type GoodVibesClient,
  type ProgramAccountRef,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import { DRIVER_IDS, type ProgramSignIn, type SignInStep } from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

type Client = Pick<GoodVibesClient, 'call'>;

const OTHER_NAMES: Readonly<Record<string, string>> = { claude: 'claude-code', agy: 'antigravity' };

/** What a program is called on the command line: its driver, or the id of an ACP agent. */
export function programLoginName(typed: string): string {
  return OTHER_NAMES[typed] ?? typed;
}

/** This terminal is used from another machine, and that one has the browser. */
export function isReachedOverSsh(): boolean {
  return Boolean(process.env['SSH_CONNECTION'] || process.env['SSH_TTY']);
}

export async function namedProgram(client: Client, name: string): Promise<ProgramAccountRef | undefined> {
  const call: ProgramRpcCall = (method, params, options) => client.call(method, params, options);
  const accounts = await listProgramAccounts(call, DRIVER_IDS.map((id) => ({ id })));
  return accounts.find((account) => (account.acpAgentId ?? account.driverId) === name);
}

/** An address only has to be pasted when the browser is on another machine. */
function endsByItself(page: Extract<SignInStep, { kind: 'page' }>, remote: boolean): boolean {
  return !page.needsConsent && page.bringsBack !== 'code' && !(remote && page.bringsBack === 'address');
}

export async function signInOnCommandLine(
  client: Client,
  account: ProgramAccountRef,
  options: { readonly sshActive: boolean; readonly write: (text: string) => void },
): Promise<void> {
  const call: ProgramRpcCall = (method, params, callOptions) => client.call(method, params, callOptions);
  const say = (text: string): void => options.write(`${sanitizeDisplayText(text)}\n`);
  const { methods, name, help } = await loadProgramAccount(call, account);
  if (methods.length === 0) {
    say(help ?? `${name} cannot be signed in to from GoodVibes.`);
    return;
  }
  const remote = options.sshActive || isReachedOverSsh();
  const begun = await startProgramSignIn(call, account, { remote });
  let latest: ProgramSignIn = begun;
  // The program goes on by itself once its page is known.
  await followProgramSignIn(call, begun, (signIn) => { latest = signIn; }, () => latest.step !== undefined);
  const { step } = latest;
  if (latest.isElsewhere) say(`A sign-in to ${name} is running on another device.`);
  else if (step?.kind === 'code') say(`Open ${step.url} and enter the code ${step.code} to sign in to ${name}.`);
  else if (step?.kind === 'page' && endsByItself(step, remote)) say(`Open ${step.url} to sign in to ${name}.`);
  else if (step) {
    await cancelProgramSignIn(call, latest.id);
    say(`${name} asks more than fits here. Sign in from the full-screen terminal app or the settings of the web app.`);
  } else say(latest.state === 'signed-in' ? `Signed in to ${name}.` : latest.error ?? `The sign-in to ${name} did not succeed.`);
}
