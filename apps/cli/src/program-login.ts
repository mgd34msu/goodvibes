/** `/login` where there is no screen: says what to do in the browser, and asks line by line for what comes back. */
import {
  answerProgramSignIn,
  cancelProgramSignIn,
  followProgramSignIn,
  loadProgramAccount,
  loadProgramAccounts,
  startProgramSignIn,
  type GoodVibesClient,
  type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import {
  isSignInOver,
  type ProgramAccountSettings,
  type ProgramRef,
  type ProgramSignIn,
  type SignInAnswer,
  type SignInField,
  type SignInMethod,
  type SignInStep,
} from '@goodvibes/contracts';
import { sanitizeDisplayText } from './tui/ansi-sanitize.ts';

type Client = Pick<GoodVibesClient, 'call'>;

/** A terminal that shows and reads one line after another. */
export interface LineTerminal {
  write(text: string): void;
  /** What the user types, kept out of the history. Nothing when they cancel, or once `signal` is aborted. */
  ask(question: string, options: { readonly isHidden?: boolean | undefined; readonly signal: AbortSignal }): Promise<string | undefined>;
  /** Asks until it gets yes or no; Enter alone is no. Any other line goes to the chat. */
  askYesNo(question: string, signal: AbortSignal): Promise<boolean | undefined>;
  choose(title: string, choices: ReadonlyArray<{ readonly id: string; readonly label: string; readonly detail?: string | undefined }>): Promise<string | undefined>;
  /** Ctrl+C aborts the signal `work` gets. */
  untilStopped(work: (stopped: AbortSignal) => Promise<void>): Promise<void>;
  /** Nobody can read or type here any more. */
  isClosed(): boolean;
  /** The browser of the user is on another machine than GoodVibes. */
  isRemote(): boolean;
}

export type SubscriptionId = 'openai-codex' | 'github-copilot';

export const SUBSCRIPTION_LOGINS: Readonly<Record<string, SubscriptionId>> = {
  chatgpt: 'openai-codex',
  'openai-codex': 'openai-codex',
  copilot: 'github-copilot',
  'github-copilot': 'github-copilot',
};

const SUBSCRIPTION_NAMES: Readonly<Record<SubscriptionId, string>> = {
  'openai-codex': 'OpenAI ChatGPT',
  'github-copilot': 'GitHub Copilot',
};

const LOOK_EVERY_MS = 1_000;
const ADDRESS_QUESTION = 'Address the browser ended on';
const CANCEL_HINT = 'Waiting for the sign-in. Ctrl+C cancels it.';
const CANCELLED = 'The sign-in was cancelled.';

const OTHER_NAMES: Readonly<Record<string, string>> = { claude: 'claude-code', agy: 'antigravity' };

/** What a program is called on the command line: its driver, or the id of an ACP agent. */
export function programLoginName(typed: string): string {
  return OTHER_NAMES[typed] ?? typed;
}

/** This terminal is used from another machine, and that one has the browser. */
export function isReachedOverSsh(): boolean {
  return Boolean(process.env['SSH_CONNECTION'] || process.env['SSH_TTY']);
}

async function accountNamed(client: Client, name: string): Promise<ProgramAccountSettings | undefined> {
  const call: ProgramRpcCall = (method, params, options) => client.call(method, params, options);
  const { accounts } = await loadProgramAccounts(call);
  return accounts.find(({ driverId, acpAgentId }) => (acpAgentId ?? driverId) === name)
    ?? accounts.find((account) => account.name.toLowerCase() === name);
}

/** The program somebody typed, by the name it has here or the one they gave it. */
export async function namedProgram(client: Client, name: string): Promise<ProgramRef | undefined> {
  const named = await accountNamed(client, name);
  return named?.isOn ? { driverId: named.driverId, acpAgentId: named.acpAgentId } : undefined;
}

/** Whether `/login` finds something by this name: a subscription, a program, also one that is off, or a provider. */
export async function canSignInTo(client: Client, typed: string): Promise<boolean> {
  const name = typed.toLowerCase();
  if (Object.hasOwn(SUBSCRIPTION_LOGINS, name) || await accountNamed(client, programLoginName(name))) return true;
  const { providers } = await client.call<{ readonly providers: ReadonlyArray<{ readonly id: string }> }>('providers.list', {});
  return providers.some(({ id }) => id.toLowerCase() === name);
}

function oneLine(text: string): string {
  return sanitizeDisplayText(text).replace(/\s+/g, ' ').trim();
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Until `ms` have passed or the signal is aborted. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** What the call brings, or nothing once the user stopped waiting for it. `tooLate` gets what it brings after that. */
async function unlessStopped<T>(call: Promise<T>, stopped: AbortSignal, tooLate?: (value: T) => void): Promise<T | undefined> {
  const { promise, resolve, reject } = Promise.withResolvers<T | undefined>();
  const giveUp = (): void => resolve(undefined);
  if (stopped.aborted) giveUp();
  stopped.addEventListener('abort', giveUp, { once: true });
  call.then((value) => (stopped.aborted ? tooLate?.(value) : resolve(value)), reject);
  try {
    return await promise;
  } finally {
    stopped.removeEventListener('abort', giveUp);
  }
}

/** Asks for one part of the answer after the other. Nothing when the user cancels. */
class StepQuestions {
  constructor(
    private readonly terminal: LineTerminal,
    private readonly signal: AbortSignal,
  ) {}

  async answerTo(step: SignInStep): Promise<SignInAnswer | undefined> {
    if (step.kind === 'form') return this.fill(step.fields);
    if (step.kind !== 'page') return undefined;
    if (step.needsConsent) {
      const agrees = await this.terminal.askYesNo('Open this page? (y/n)', this.signal);
      return agrees === undefined ? undefined : { kind: 'consent', agrees };
    }
    const text = await this.insist(step.bringsBack === 'code' ? 'Code from the page' : ADDRESS_QUESTION);
    return text === undefined ? undefined : { kind: 'text', text };
  }

  private async fill(fields: readonly SignInField[]): Promise<SignInAnswer | undefined> {
    const values: Record<string, string> = {};
    for (const { name, label, isSecret, isStored, isOptional } of fields) {
      const question = `${oneLine(label)}${isStored ? ' (Enter keeps the stored one)' : isOptional ? ' (may stay empty)' : ''}`;
      const typed = isStored || isOptional
        ? await this.terminal.ask(question, { isHidden: isSecret, signal: this.signal })
        : await this.insist(question, isSecret);
      if (typed === undefined) return undefined;
      values[name] = typed.trim();
    }
    return { kind: 'form', values };
  }

  async insist(question: string, isHidden = false): Promise<string | undefined> {
    for (;;) {
      const typed = await this.terminal.ask(question, { isHidden, signal: this.signal });
      if (typed === undefined || typed.trim()) return typed?.trim();
    }
  }
}

/** The page returns to the program by itself, unless the browser is on another machine. */
function needsTyping(step: SignInStep, remote: boolean): boolean {
  if (step.kind === 'form') return true;
  return step.kind === 'page' && (step.needsConsent === true || step.bringsBack === 'code' || (remote && step.bringsBack === 'address'));
}

function stepLines(name: string, step: SignInStep, message: string | undefined): readonly string[] {
  if (step.kind === 'code') return [`Open ${step.url} and enter the code ${step.code} to sign in to ${name}.`];
  if (step.kind === 'page' && !step.needsConsent) return [`Open ${step.url} to sign in to ${name}.`];
  return [...(message ? [message] : []), ...(step.kind === 'page' ? [step.url] : [])];
}

function terminalOnly(name: string): string {
  return `${name} asks its questions in a terminal of its own. Sign in from the settings of the web app, or from the terminal app started without --inline and --accessible.`;
}

async function chosenMethod(terminal: LineTerminal, name: string, methods: readonly SignInMethod[]): Promise<SignInMethod | undefined> {
  if (methods.length === 1) return methods[0];
  const id = await terminal.choose(`Sign in to ${oneLine(name)}`, methods.map((method) => ({
    id: method.id,
    label: oneLine(method.label),
    ...(method.description ? { detail: oneLine(method.description) } : {}),
  })));
  return methods.find((method) => method.id === id);
}

export async function signInToProgramInLines(client: Client, program: ProgramRef, terminal: LineTerminal, remote: boolean): Promise<void> {
  const call: ProgramRpcCall = (method, params, callOptions) => client.call(method, params, callOptions);
  const say = (text: string): void => terminal.write(`${sanitizeDisplayText(text)}\n`);
  await terminal.untilStopped(async (stopped) => {
    let isEndedElsewhere = false;
    for (;;) {
      let told: string | undefined;
      const known = await unlessStopped(loadProgramAccount(call, program, ({ isStarting, detail }) => {
        if (isStarting && detail && detail !== told) say(told = detail);
      }, () => stopped.aborted), stopped);
      if (!known) return;
      const { methods, name, help, signIn } = known;
      if (isEndedElsewhere && known.state === 'signed-in') {
        say(`Signed in to ${name}.`);
        return;
      }
      let running = signIn && !isSignInOver(signIn) ? signIn : undefined;
      if (!running) {
        if (methods.length === 0) {
          say(help ?? `${name} cannot be signed in to from GoodVibes.`);
          return;
        }
        const method = await chosenMethod(terminal, name, methods);
        if (!method || stopped.aborted) return;
        if (method.isInTerminal) {
          say(terminalOnly(name));
          return;
        }
        running = await unlessStopped(
          startProgramSignIn(call, program, { method: method.id, remote }),
          stopped,
          ({ id, isElsewhere }) => { if (!isElsewhere) void cancelProgramSignIn(call, id).catch((err: unknown) => say(errorText(err))); },
        );
        if (!running) {
          say(CANCELLED);
          return;
        }
      }
      if (!running.isElsewhere) {
        await followInLines({ call, name, begun: running, terminal, remote, say, stopped });
        return;
      }
      say(`A sign-in to ${name} is running on another device.`);
      if (!await terminal.askYesNo('Cancel it and sign in here? (y/n)', stopped) || stopped.aborted) return;
      isEndedElsewhere = !await cancelProgramSignIn(call, running.id);
    }
  });
}

async function followInLines({ call, name, begun, terminal, remote, say, stopped }: {
  readonly call: ProgramRpcCall;
  readonly name: string;
  readonly begun: ProgramSignIn;
  readonly terminal: LineTerminal;
  readonly remote: boolean;
  readonly say: (text: string) => void;
  readonly stopped: AbortSignal;
}): Promise<void> {
  const cancel = (): void => { void cancelProgramSignIn(call, begun.id).catch((err: unknown) => say(errorText(err))); };
  if (stopped.aborted) cancel();
  stopped.addEventListener('abort', cancel, { once: true });
  let told: string | undefined;
  let asked: { readonly about: string; readonly stop: AbortController } | undefined;
  let isLeft = false;

  const ask = (step: SignInStep, about: string): void => {
    const stop = new AbortController();
    asked = { about, stop };
    void new StepQuestions(terminal, AbortSignal.any([stop.signal, stopped])).answerTo(step).then(async (answer) => {
      if (stop.signal.aborted || stopped.aborted) return;
      if (answer) await answerProgramSignIn(call, begun.id, answer);
      else cancel();
    }).catch((err: unknown) => say(errorText(err))).finally(() => { asked = undefined; });
  };

  const ended = await followProgramSignIn(call, begun, (signIn) => {
    if (stopped.aborted || isSignInOver(signIn)) return;
    const { step, message } = signIn;
    const about = JSON.stringify([step, step ? undefined : message]);
    if (asked) {
      // What was asked for is no longer wanted.
      if (step && asked.about !== about) asked.stop.abort();
      return;
    }
    if (step?.kind === 'terminal') {
      say(terminalOnly(name));
      isLeft = true;
      return;
    }
    const isAsking = step !== undefined && needsTyping(step, remote);
    if (told !== about) {
      told = about;
      if (step) stepLines(name, step, message).forEach(say);
      else if (message) say(message);
      if (step && !isAsking) say(CANCEL_HINT);
    }
    if (isAsking) ask(step, about);
  }, () => isLeft || (terminal.isClosed() && told !== undefined && !asked));
  asked?.stop.abort();
  stopped.removeEventListener('abort', cancel);
  if (isLeft || terminal.isClosed()) return;
  say(ended?.state === 'signed-in' ? `Signed in to ${name}.`
    : ended?.state === 'cancelled' ? CANCELLED
      : ended?.error ?? `The sign-in to ${name} did not succeed.`);
}

interface SubscriptionStart {
  readonly flowId: string;
  readonly kind: 'pkce' | 'device-code';
  readonly authorizationUrl?: string | undefined;
  readonly verificationUri?: string | undefined;
  readonly userCode?: string | undefined;
  readonly localCallbackListening?: boolean | undefined;
  readonly intervalSec?: number | undefined;
}

/** The accounts of GoodVibes' own agent. */
export async function signInToSubscriptionInLines(client: Client, provider: SubscriptionId, terminal: LineTerminal, remote: boolean): Promise<void> {
  const name = SUBSCRIPTION_NAMES[provider];
  const say = (text: string): void => terminal.write(`${oneLine(text)}\n`);
  await terminal.untilStopped(async (stopped) => {
    const giveUp = async (id: string): Promise<void> => { await client.call('auth.subscription.cancel', { flowId: id }); };
    const flow = await unlessStopped(
      client.call<SubscriptionStart>('auth.subscription.start', { provider, ...(remote ? { remote: true } : {}) }),
      stopped,
      ({ flowId: id }) => { void giveUp(id).catch((err: unknown) => say(errorText(err))); },
    );
    if (!flow) {
      say(CANCELLED);
      return;
    }
    const { flowId, userCode } = flow;
    const page = flow.authorizationUrl ?? flow.verificationUri ?? '';
    const asksAddress = flow.kind === 'pkce' && !flow.localCallbackListening;
    say(`Open ${page} ${userCode ? `and enter the code ${userCode} ` : ''}to sign in to ${name}.`);
    if (!asksAddress) say(CANCEL_HINT);

    const over = new AbortController();
    const cancel = async (): Promise<void> => {
      over.abort();
      await giveUp(flowId);
      say(CANCELLED);
    };
    const takeAddress = async (): Promise<void> => {
      const questions = new StepQuestions(terminal, AbortSignal.any([over.signal, stopped]));
      while (!over.signal.aborted) {
        const codeOrUrl = await questions.insist(ADDRESS_QUESTION);
        if (over.signal.aborted || stopped.aborted) return;
        if (codeOrUrl === undefined) return cancel();
        await client.call<{ readonly message?: string }>('auth.subscription.complete', { flowId, codeOrUrl }).then(
          ({ message }) => { over.abort(); say(message ?? `Signed in to ${name}.`); },
          (err: unknown) => say(errorText(err)),
        );
      }
    };
    const typing = asksAddress ? takeAddress().catch((err: unknown) => say(errorText(err))) : undefined;
    // GitHub says how often it may be asked.
    const lookEveryMs = Math.max(LOOK_EVERY_MS, (flow.intervalSec ?? 0) * 1_000);
    const signal = AbortSignal.any([over.signal, stopped]);
    while (!signal.aborted && !(terminal.isClosed() && !typing)) {
      await pause(lookEveryMs, signal);
      if (signal.aborted) break;
      // A connection that is away for a moment does not end the sign-in.
      const { status, message } = await client.call<{ status: string; message?: string }>('auth.subscription.status', { flowId })
        .catch(() => ({ status: 'pending', message: undefined }));
      if (status === 'pending' || over.signal.aborted) continue;
      over.abort();
      say(message ?? (status === 'authorized' ? `Signed in to ${name}.` : `The sign-in to ${name} did not succeed.`));
    }
    if (stopped.aborted && !over.signal.aborted) await cancel();
    await typing;
  });
}
