/** Signing in to Codex. An app-server of its own does it and keeps the sign-in; GoodVibes only shows its steps. */
import type { SignInMethod } from '@goodvibes/contracts';
import { orAborted, type DriverAuthStatus, type SignInRun, type SignInStage } from '@goodvibes/driver-core';
import { stopChildGracefully } from '@goodvibes/sandbox';
import { CodexAppServer, CodexRefusalError, codexErrorText, type CodexSubprocessLike } from './app-server.ts';
import { record, type Fields } from './fields.ts';
import type { CodexRequest } from './models.ts';

export type CodexSignInMethodId = 'chatgpt' | 'api-key';

export const CODEX_SIGN_IN_METHODS: ReadonlyArray<SignInMethod & { readonly id: CodexSignInMethodId }> = [
  { id: 'chatgpt', label: 'ChatGPT', description: 'Your ChatGPT plan' },
  { id: 'api-key', label: 'API key', description: 'An OpenAI API key, billed by use. Codex keeps it.' },
];

const START_TIMEOUT_MS = 15_000;
const CANCEL_TIMEOUT_MS = 5_000;

/** How an account that is not a ChatGPT one signs in. */
const OTHER_ACCOUNTS: Readonly<Record<string, string>> = {
  apiKey: 'with an API key',
  amazonBedrock: 'through Amazon Bedrock',
  gcp: 'through Google Cloud',
};

/** What `account/read` says about the account. */
export function codexAuthStatus(answer: Fields): DriverAuthStatus {
  const account = record(answer['account']);
  const { type, email, planType } = account ?? {};
  const detail = typeof type === 'string' ? OTHER_ACCOUNTS[type] : undefined;
  return {
    driverId: 'codex',
    loggedIn: account !== undefined,
    supported: true,
    ...(!account && answer['requiresOpenaiAuth'] === false ? { isNotNeeded: true } : {}),
    ...(typeof email === 'string' && email ? { email } : {}),
    ...(typeof planType === 'string' && planType ? { subscriptionType: planType } : {}),
    ...(type === 'chatgpt' ? { planLabel: chatGptPlan(planType) } : {}),
    ...(detail ? { detail } : {}),
  };
}

function chatGptPlan(planType: unknown): string {
  const isNamed = typeof planType === 'string' && planType !== '' && planType !== 'unknown';
  return isNamed ? `ChatGPT ${planType.charAt(0).toUpperCase()}${planType.slice(1).replaceAll('_', ' ')}` : 'ChatGPT';
}

/** Whether Codex does not know a request at all, which an earlier version does not. */
export function isTooOld(err: unknown): boolean {
  return err instanceof CodexRefusalError && /unknown (?:method|variant)|method not found|unsupported method/i.test(err.message);
}

export const CODEX_TOO_OLD = 'This version of Codex cannot be signed in from GoodVibes. Update Codex.';

function whyNoCode(err: unknown): unknown {
  const said = err instanceof Error ? err.message : '';
  return /device code login is not enabled|status:? (?:code:? )?(?:403|404)\b/i.test(said)
    ? new Error('This ChatGPT account does not let Codex sign in with a code. You can allow it on the security page of your ChatGPT settings, sign in through the browser, or give Codex an API key.')
    : err;
}

interface LoginEnd {
  readonly isSignedIn: boolean;
  readonly error: string;
}

/** The sign-ins Codex says are over. One can be over before Codex has said which one it began. */
class LoginEnds {
  private readonly ends = new Map<string, { readonly promise: Promise<LoginEnd>; readonly resolve: (end: LoginEnd) => void }>();

  private slot(loginId: string) {
    const known = this.ends.get(loginId) ?? Promise.withResolvers<LoginEnd>();
    this.ends.set(loginId, known);
    return known;
  }

  note({ loginId, success, error }: Fields): void {
    if (typeof loginId === 'string') this.slot(loginId).resolve({ isSignedIn: success === true, error: error ? codexErrorText(error) : '' });
  }

  of(loginId: string): Promise<LoginEnd> {
    return this.slot(loginId).promise;
  }
}

export interface CodexSignInOptions {
  readonly method: CodexSignInMethodId;
  /** The browser is on another device: ChatGPT cannot return to this one, so its page asks for a code. */
  readonly remote: boolean;
  readonly startProgram: () => Promise<CodexSubprocessLike>;
  readonly stopSessions: () => Promise<void>;
  /** Throws when the sign-in cannot be kept as this account needs it. */
  readonly check?: ((request: CodexRequest) => Promise<void>) | undefined;
}

async function signInWithChatGpt(server: CodexAppServer, ends: LoginEnds, remote: boolean, stage: SignInStage): Promise<void> {
  const { signal } = stage;
  let loginId: string | undefined;
  try {
    const begun = record(await orAborted(server.request(
      'account/login/start',
      { type: remote ? 'chatgptDeviceCode' : 'chatgpt' },
      { onAnswer: (answer) => { const id = record(answer)?.['loginId']; if (typeof id === 'string') loginId = id; } },
    ), signal));
    const { authUrl, verificationUrl, userCode } = begun ?? {};
    if (!loginId) throw new Error('Codex began no sign-in.');
    if (remote) {
      if (typeof verificationUrl !== 'string' || typeof userCode !== 'string') throw new Error('Codex gave no code for the sign-in.');
      stage.show({ kind: 'code', url: verificationUrl, code: userCode }, 'Open the page and enter this code.');
    } else {
      if (typeof authUrl !== 'string') throw new Error('Codex gave no page for the sign-in.');
      stage.show({ kind: 'page', url: authUrl }, 'Sign in on the page of ChatGPT. The rest happens by itself.');
    }
    const end = await orAborted(ends.of(loginId), signal);
    loginId = undefined;
    if (!end.isSignedIn) throw new Error(end.error || 'ChatGPT did not accept the sign-in.');
  } catch (err) {
    throw remote ? whyNoCode(err) : err;
  } finally {
    if (loginId) await server.request('account/login/cancel', { loginId }, { timeoutMs: CANCEL_TIMEOUT_MS }).catch(() => {});
  }
}

async function signInWithKey(server: CodexAppServer, stage: SignInStage): Promise<void> {
  stage.show(
    { kind: 'form', fields: [{ name: 'apiKey', label: 'OpenAI API key', isSecret: true }] },
    'Codex keeps the key. GoodVibes does not.',
  );
  await stage.answer(async (answer) => {
    const apiKey = answer.kind === 'form' ? answer.values['apiKey']?.trim() : undefined;
    if (!apiKey) throw new Error('Enter the API key.');
    // What Codex says about a key it refuses can contain the key.
    await server.request('account/login/start', { type: 'apiKey', apiKey }).catch((err: unknown) => {
      throw new Error(isTooOld(err) ? CODEX_TOO_OLD : 'Codex did not take this API key.');
    });
  });
}

/** Starts an app-server for one sign-in and ends it when that is over. */
export async function withOwnServer(
  startProgram: () => Promise<CodexSubprocessLike>,
  signal: AbortSignal,
  onNotice: (method: string, params: Fields) => void,
  work: (server: CodexAppServer) => Promise<void>,
): Promise<void> {
  const program = await startProgram();
  const gone = Promise.withResolvers<never>();
  gone.promise.catch(() => {});
  const server = new CodexAppServer(program, {
    onNotice,
    onRequest: (id, name) => server.answer(id, name, undefined),
    onEnd: () => gone.reject(server.endedError('Codex ended before the sign-in was finished')),
  });
  try {
    await Promise.race([orAborted(server.initialize(START_TIMEOUT_MS), signal).then(() => work(server)), gone.promise]);
  } finally {
    await server.close();
    await stopChildGracefully(program, { graceMs: 250, forcedExitMs: 2_000 });
  }
}

export function codexSignIn({ method, remote, startProgram, stopSessions, check }: CodexSignInOptions): SignInRun {
  return async (stage) => {
    const { signal } = stage;
    await orAborted(stopSessions(), signal);
    const ends = new LoginEnds();
    const noteEnd = (name: string, params: Fields): void => { if (name === 'account/login/completed') ends.note(params); };
    try {
      await withOwnServer(startProgram, signal, noteEnd, async (server) => {
        await check?.((name, params, timeoutMs) => server.request(name, params, { timeoutMs }));
        if (method === 'api-key') await signInWithKey(server, stage);
        else await signInWithChatGpt(server, ends, remote, stage);
        stage.checking('Codex checks the account…');
        const status = codexAuthStatus(record(await orAborted(server.request('account/read', { refreshToken: false }), signal)) ?? {});
        if (!status.loggedIn) throw new Error('Codex says that it is not signed in.');
      });
    } catch (err) {
      throw isTooOld(err) ? new Error(CODEX_TOO_OLD) : err;
    }
  };
}
