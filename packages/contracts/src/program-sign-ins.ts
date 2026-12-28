/**
 * Signing in to the outside programs: one shape for all of them, so that a client needs one screen.
 * Without zod, like the rest of what the web app loads first.
 */
import type { DriverId } from './programs.ts';

/** How long a sign-in waits for the user. */
export const SIGN_IN_LIMIT_MS = 5 * 60_000;

export const MAX_SIGN_IN_LINK_CHARS = 16_384;
export const MAX_SIGN_IN_FIELDS = 16;
export const MAX_SIGN_IN_ANSWER_CHARS = 16_384;

/** Whether the host of an address, as `URL` writes it, is this computer: `localhost`, 127.0.0.0/8 or `::1`. */
export function isThisComputer(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === 'localhost' || host === '[::1]' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host);
}

/** One of the ways a program offers to sign in. */
export interface SignInMethod {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  /** The program asks its questions in a terminal, which not every client can show. */
  readonly isInTerminal?: boolean | undefined;
}

export interface SignInField {
  readonly name: string;
  readonly label: string;
  readonly isSecret: boolean;
  /** GoodVibes keeps a value for it already; an empty answer leaves that one as it is. */
  readonly isStored?: boolean | undefined;
  readonly isOptional?: boolean | undefined;
}

/** What the user has to do now. */
export type SignInStep =
  | {
      readonly kind: 'page';
      readonly url: string;
      /** What the user brings back from the page and pastes. Without it the program hears of the end by itself. */
      readonly bringsBack?: 'code' | 'address' | undefined;
      /** The program asked for this page itself, and nobody opens it before the user agrees. */
      readonly needsConsent?: boolean | undefined;
    }
  | { readonly kind: 'code'; readonly url: string; readonly code: string }
  | {
      readonly kind: 'form';
      readonly fields: readonly SignInField[];
      /** A text out of the message that the user needs elsewhere, and what it is, for "Copy …". */
      readonly toCopy?: { readonly what: string; readonly text: string } | undefined;
    }
  /** The program runs in this terminal and asks its questions there. */
  | { readonly kind: 'terminal'; readonly ptyId: string };

export type SignInState = 'starting' | 'waiting' | 'checking' | 'signed-in' | 'failed' | 'cancelled';

/** A sign-in as a client sees it. */
export interface ProgramSignIn {
  readonly id: string;
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  /** An MCP server the program has in its own settings; without one it is the program's account. */
  readonly server?: string | undefined;
  readonly method: string;
  readonly state: SignInState;
  readonly step?: SignInStep | undefined;
  /** What is going on, or what to do. */
  readonly message?: string | undefined;
  readonly error?: string | undefined;
  readonly startedAt: number;
  readonly endsAt: number;
  /** Another device started it: this one only learns that it runs, and can cancel it. */
  readonly isElsewhere?: boolean | undefined;
}

export const SIGN_IN_ELSEWHERE = 'A sign-in is running on another device.';

/** The one that runs, when another device started it. */
export function signInElsewhere({ signIn }: { readonly signIn?: ProgramSignIn | undefined }): ProgramSignIn | undefined {
  return signIn?.isElsewhere && !isSignInOver(signIn) ? signIn : undefined;
}

export type SignInAnswer =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'form'; readonly values: Readonly<Record<string, string>> }
  | { readonly kind: 'consent'; readonly agrees: boolean };

/** What `drivers.auth.status` answers. */
export interface ProgramAccountStatus {
  readonly driverId: DriverId;
  readonly acpAgentId?: string | undefined;
  readonly name: string;
  /** Of the program. */
  readonly version?: string | undefined;
  /** `unknown`: the program cannot say it, and no sign-in was seen yet. `not-needed`: it works without one. */
  readonly state: 'signed-in' | 'signed-out' | 'not-needed' | 'unknown' | 'not-installed';
  /** The program has not answered yet. Who asks again gets its answer as soon as it is there. */
  readonly isStarting?: boolean | undefined;
  readonly email?: string | undefined;
  readonly plan?: string | undefined;
  /** How it is signed in when that is not an account with an email, or why it is not. */
  readonly detail?: string | undefined;
  /** Empty when it cannot be signed in from here. */
  readonly methods: readonly SignInMethod[];
  readonly canSignOut: boolean;
  /** Where to do what GoodVibes cannot. */
  readonly help?: string | undefined;
  /** MCP servers of the program itself that the user does not want in GoodVibes. */
  readonly leftOutServers?: readonly string[] | undefined;
  readonly signIn?: ProgramSignIn | undefined;
}

/** An MCP server that is in the settings of a program itself. */
export interface ProgramServerRef {
  readonly driverId: DriverId;
  readonly name: string;
}

/** What came of its missing sign-in. */
export interface ProgramServer extends ProgramServerRef {
  readonly signedIn?: boolean | undefined;
  /** The program works without it in GoodVibes. */
  readonly leftOut?: boolean | undefined;
  /** The user is not told again that it needs a sign-in. */
  readonly quiet?: boolean | undefined;
}

export type ProgramServerChoice = 'use' | 'leave-out' | 'quiet';

export function isSameServer(a: ProgramServerRef, b: ProgramServerRef): boolean {
  return a.driverId === b.driverId && a.name === b.name;
}

/** Whether the program can be told to work without the server: neither takes every name for that. */
export function canLeaveOutServer({ driverId, name }: ProgramServerRef): boolean {
  return driverId === 'codex' ? !name.includes('.') : /^[\w-]+$/.test(name);
}

export interface ProgramServerAction {
  readonly id: 'sign-in' | ProgramServerChoice;
  readonly label: string;
}

/** What the user can do about a server that needs a sign-in, as things stand with it. */
export function programServerActions(ref: ProgramServerRef, known: ProgramServer | undefined): readonly ProgramServerAction[] {
  if (known?.signedIn) return [];
  if (known?.leftOut) return [{ id: 'use', label: 'Use it again' }];
  return [
    { id: 'sign-in', label: 'Sign in' },
    ...(canLeaveOutServer(ref) ? [{ id: 'leave-out', label: 'Do not use this server in GoodVibes' } as const] : []),
    known?.quiet ? { id: 'use', label: 'Tell me again' } : { id: 'quiet', label: 'Do not tell me again' },
  ];
}

/** What came of the sign-in a server needs; nothing while it still needs it. */
export function programServerNote(server: ProgramServer | undefined, program: string): string | undefined {
  if (server?.leftOut) return `Not used in GoodVibes, from the next start of ${program} on.`;
  if (server?.signedIn) return 'Signed in.';
  return server?.quiet ? 'You are not told about it again.' : undefined;
}

/** Where the key of an MCP server is sent; without a header as `Authorization: Bearer …`. The key itself is never shown. */
export interface McpServerKey {
  readonly header?: string | undefined;
}

/** A variable of a local MCP server. A secret one comes without its value. */
export interface McpServerVariable {
  readonly name: string;
  readonly value?: string | undefined;
}

/** How an MCP server that GoodVibes connects itself stands with its sign-in and its key, as `mcp.servers.list` answers. */
export interface McpServerSignIn {
  /** It has none, or one that no longer holds. */
  readonly needsSignIn?: boolean | undefined;
  /** It has no key, or the server refused it. With `needsSignIn` as well when either may be what it wants. */
  readonly needsKey?: 'missing' | 'refused' | undefined;
  readonly key?: McpServerKey | undefined;
  readonly signedIn?: boolean | undefined;
  /** The one that runs, or the last one when that failed. */
  readonly signIn?: ProgramSignIn | undefined;
}

/**
 * What a server no longer has use for: a key when a program takes its place, variables when an address does, and a
 * sign-in when it is at another address.
 */
export type McpNotKept = 'key' | 'headers' | 'variables' | 'sign-in';

/** That as a sentence, as `mcp.servers.add` answers a change; nothing when all was kept. */
export function mcpNotKeptLine(notKept: readonly McpNotKept[] = []): string | undefined {
  const names = notKept.map((one) => (one === 'headers' && notKept.includes('key') ? 'other headers' : one));
  const last = names.pop();
  if (last === undefined) return undefined;
  const were = names.length > 0 || last === 'headers' || last === 'variables' ? 'were' : 'was';
  return `Its ${names.length > 0 ? `${names.join(', ')} and ` : ''}${last} belonged to the old ${notKept.includes('variables') ? 'command' : 'address'} and ${were} removed.`;
}

/** For a field with the address or the command of a server, which `mcp.servers.list` answers without the secrets in it. */
export function hiddenPartLine(target: string, isProgram: boolean): string | undefined {
  if (!/\[REDACTED(?::[^\]]*)?\]/.test(target)) return undefined;
  return `A secret in the ${isProgram ? 'command' : 'address'} is hidden here. To change the ${isProgram ? 'command' : 'address'}, type all of it.`;
}

/** What becomes of an MCP server when the calls that run at it have ended: changed settings apply, it only connects anew, or it goes. */
export type McpServerAfterCalls = 'change' | 'reconnect' | 'remove';

const AFTER_CALLS: Record<McpServerAfterCalls, string> = {
  change: 'The change applies',
  reconnect: 'Reconnects',
  remove: 'Is removed',
};

export function mcpServerAfterCallsLine(afterCalls: McpServerAfterCalls | undefined): string | undefined {
  return afterCalls && `${AFTER_CALLS[afterCalls]} when its running calls have ended.`;
}

/** Whether it was removed and only its running calls keep it: there is nothing left to do with it. */
export function isMcpServerLeaving({ afterCalls }: Pick<McpServerStanding, 'afterCalls'>): boolean {
  return afterCalls === 'remove';
}

export function isSigningIn({ signIn }: { readonly signIn?: ProgramSignIn | undefined }): boolean {
  return signIn !== undefined && !isSignInOver(signIn);
}

/** Whether there is something to sign in to; one that is signed in can be signed out of. */
export function offersSignIn({ needsSignIn, signIn }: McpServerSignIn): boolean {
  return needsSignIn === true || signIn !== undefined;
}

/** One line on it; nothing for a server that works without a sign-in and a key. */
export function mcpServerSignInLine(server: McpServerSignIn): string | undefined {
  const { needsSignIn, needsKey, signedIn, signIn } = server;
  if (signIn?.state === 'failed') return signIn.error ?? 'The sign-in did not succeed.';
  if (signIn && isSigningIn(server)) return signIn.isElsewhere ? SIGN_IN_ELSEWHERE : signIn.message ?? 'Signing in…';
  if (needsKey === 'refused') return `The key was refused.${needsSignIn ? ' You can sign in instead.' : ''}`;
  if (needsKey) return needsSignIn ? 'Needs a sign-in or a key.' : 'Needs a key.';
  if (needsSignIn) return 'Needs a sign-in.';
  return signedIn ? 'Signed in.' : undefined;
}

/** The same in two or three words, for a list. */
export function mcpServerNeedLabel(server: McpServerSignIn): string | undefined {
  const { needsSignIn, needsKey } = server;
  if (isSigningIn(server)) return 'signing in';
  if (needsKey === 'refused') return 'key refused';
  if (needsKey) return needsSignIn ? 'sign-in or key needed' : 'key needed';
  return needsSignIn ? 'sign-in needed' : undefined;
}

/** A tool that a server lists and that can't be used, and why, in a few words. One without a name has neither. */
export interface McpLeftOutTool {
  readonly name?: string | undefined;
  readonly why?: string | undefined;
}

/** All of them in one sentence, those with the same reason together. */
export function mcpLeftOutToolsLine(tools: readonly McpLeftOutTool[] | undefined): string | undefined {
  if (!tools?.length) return undefined;
  const namesByReason = new Map<string, string[]>();
  let withoutName = 0;
  for (const { name, why } of tools) {
    if (name === undefined || why === undefined) {
      withoutName += 1;
      continue;
    }
    const names = namesByReason.get(why) ?? [];
    names.push(`"${name}"`);
    namesByReason.set(why, names);
  }
  const groups = [...namesByReason].map(([why, names]) => `${names.join(', ')} (${why})`);
  return `Tools that can't be used: ${[...groups, ...(withoutName > 0 ? [`${withoutName} without a name`] : [])].join('; ')}.`;
}

/** How an MCP server stands altogether, as `mcp.servers.list` answers. */
export interface McpServerStanding extends McpServerSignIn {
  readonly status?: string | undefined;
  /** It is being started, or tried with changed settings while it is connected. */
  readonly isStarting?: boolean | undefined;
  readonly nextRetryAt?: number | undefined;
  /** Why it is not connected; while it is being started, why it was not before that. */
  readonly lastError?: string | undefined;
  readonly afterCalls?: McpServerAfterCalls | undefined;
  /** It was stopped, but a program of it is still there: why, as a sentence. */
  readonly notEnded?: string | undefined;
  /** See `mcpLeftOutToolsLine`. */
  readonly leftOutTools?: readonly McpLeftOutTool[] | undefined;
}

/**
 * How often a screen with the servers reads them again although nothing has changed. A server at an address says nothing
 * when it goes away; reading the list has those asked that were silent for a while.
 */
export const MCP_LOOK_EVERY_MS = 30_000;

/** For an open form whose server was removed elsewhere. What was stored for that one is gone. */
export function mcpServerRemovedText({ id, key, variables = [] }: Pick<McpServerSignIn, 'key'> & {
  readonly id: string;
  readonly variables?: readonly McpServerVariable[] | undefined;
}): string {
  const again = key ? ' Enter its key again.' : variables.some(({ value }) => value === undefined) ? ' Enter its secret variables again.' : '';
  return `"${id}" was removed or renamed elsewhere. Saving adds it again.${again}`;
}

export function isMcpServerConnected({ status = 'connected' }: McpServerStanding): boolean {
  return status === 'connected';
}

/** That in a word or two, for a list. */
export function mcpServerStateLabel(server: McpServerStanding): string {
  if (isMcpServerLeaving(server)) return 'being removed';
  const isConnected = isMcpServerConnected(server);
  if (server.isStarting && !isConnected) return 'starting…';
  return mcpServerNeedLabel(server) ?? (isConnected ? 'connected' : 'not connected');
}

/**
 * What it does next by itself, and what is still left of it, as one line; nothing when that is nothing. While it is tried
 * again, which can take minutes, it says what went wrong before.
 */
export function mcpServerNextLine(server: McpServerStanding): string | undefined {
  const { isStarting, nextRetryAt, lastError, afterCalls, notEnded } = server;
  const next = (): string | undefined => {
    if (afterCalls) return mcpServerAfterCallsLine(afterCalls);
    if (isMcpServerConnected(server)) return isStarting ? 'Is starting anew. Until then it works as before.' : undefined;
    if (isStarting) return lastError && `Last error: ${lastError}`;
    return nextRetryAt !== undefined ? 'GoodVibes tries again by itself.' : undefined;
  };
  return [notEnded, next()].filter(Boolean).join(' ') || undefined;
}

export function toolCountText(count: number): string {
  return `${count} tool${count === 1 ? '' : 's'}`;
}

const NEEDS_SIGN_IN = 'needs a sign-in';

export function signInNeededText(name: string): string {
  return `${name} ${NEEDS_SIGN_IN}. Sign in, then send your message again.`;
}

/** Whether a conversation ended because its program has no account. Antigravity says it in its own words. */
export function endedForSignIn(error: string): boolean {
  return error.includes(` ${NEEDS_SIGN_IN}. `) || error.includes(' is not signed in. ');
}

export function isSignInOver(signIn: Pick<ProgramSignIn, 'state'>): boolean {
  return signIn.state === 'signed-in' || signIn.state === 'failed' || signIn.state === 'cancelled';
}

/** One line on the account of a program. The email is left to the client, which shows it when asked. */
export function programAccountLine(account: ProgramAccountStatus): string {
  if (isSigningIn(account)) return signInElsewhere(account) ? SIGN_IN_ELSEWHERE : 'A sign-in is running.';
  switch (account.state) {
    case 'signed-in':
      return ['Signed in', account.plan ? `with ${account.plan}` : '', account.detail].filter(Boolean).join(' ');
    case 'signed-out':
      return account.detail ? `Not signed in. ${account.detail}` : 'Not signed in';
    case 'not-needed':
      return 'Works without a sign-in';
    case 'not-installed':
      return 'Not installed';
    case 'unknown':
      return account.detail ?? 'Not known whether it is signed in';
  }
}

export const ACCOUNT_STATE_LABELS: Record<ProgramAccountStatus['state'], string> = {
  'signed-in': 'signed in',
  'signed-out': 'not signed in',
  'not-needed': 'no sign-in needed',
  unknown: 'not known',
  'not-installed': 'not installed',
};

/** The same in two or three words, for a list. */
export function accountStateLabel(account: ProgramAccountStatus): string {
  return isSigningIn(account) ? 'signing in' : ACCOUNT_STATE_LABELS[account.state];
}

/** A link a client may open or copy: a page on the web and nothing else. */
export function isSignInLink(value: string): boolean {
  if (value.length > MAX_SIGN_IN_LINK_CHARS || /[\s\p{Cc}]/u.test(value) || !URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return (protocol === 'https:' || protocol === 'http:') && !username && !password;
}
