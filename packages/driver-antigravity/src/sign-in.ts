/**
 * Signing in to Antigravity and out of it. Nothing else runs in a profile meanwhile: `agy` keeps one
 * account for each, and a conversation would go on with the wrong one.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { AcpHostError, acpInitializeParams, AcpRequestError, type AcpSubprocessLike } from '@goodvibes/driver-acp';
import { ProgramSignInNeededError, type DriverAuthFlowSnapshot } from '@goodvibes/driver-core';
import { readLines, stopProgram } from './agy-process.ts';
import {
  isAntigravityAuthMethod,
  keepAntigravityFiles,
  antigravityKeyName,
  readAntigravitySettings,
  removeAntigravityState,
  usesGoogleAccount,
  writeAntigravityState,
  type AntigravityAccount,
  type AntigravityAuthConfig,
  type AntigravityAuthMethod,
  type AntigravityKeyReader,
} from './auth.ts';
import { AntigravityError, endedWith, innerError } from './error.ts';
import type { AntigravityProfilePaths } from './profile.ts';
import {
  antigravityReturnAddress,
  deliverAntigravityReturn,
  lineForAntigravityLogin,
  parseAntigravitySignInLink,
  type AntigravitySignInLink,
} from './sign-in-link.ts';

const SIGN_IN_LIMIT_MS = 5 * 60_000;
const SIGN_OUT_LIMIT_MS = 90_000;
/** A start usually takes a few seconds. After this long the user is told why it takes longer. */
const SLOW_START_MS = 90_000;
const SLOW_PAGE_MS = 30_000;
/** What a program wrote last can arrive after its end. */
const LAST_WORDS_MS = 1_000;

const SIGNING_IN = 'Antigravity is being signed in. Try again when that is done.';
const SIGNING_OUT = 'Antigravity is being signed out. Try again when that is done.';

export interface AntigravityAccountCheck {
  readonly profileId: string;
  readonly auth: AntigravityAuthConfig;
  readonly signal: AbortSignal;
  /** Google's page, for a method that opens one while the session starts. An error it throws ends the program. */
  readonly onSignInLink?: ((url: string) => void) | undefined;
  readonly onStarted?: (() => void) | undefined;
  /** The program has answered the opening message. */
  readonly onInitialized?: (() => void) | undefined;
  readonly exitError?: ((code: number | undefined) => Error | undefined) | undefined;
}

export interface AntigravityAuthHost {
  /** Makes the profile ready for a start with this method, its settings included. */
  prepare(profileId: string, auth: AntigravityAuthConfig): Promise<AntigravityProfilePaths>;
  paths(profileId: string): AntigravityProfilePaths;
  readonly readKey: AntigravityKeyReader;
  /** What a method needs. Throws with what is missing. */
  authFor(method: AntigravityAuthMethod): Promise<AntigravityAuthConfig>;
  spawn(paths: AntigravityProfilePaths, auth: AntigravityAuthConfig, cwd: string, isLogin: boolean): AcpSubprocessLike;
  /** Opens a session and closes it again: proves that the account can be used, and says what it offers. */
  readAccount(check: AntigravityAccountCheck): Promise<AntigravityAccount>;
  onChanged(profileId: string): void;
}

/** What a sign-in is stopped with when nobody wants it any more. */
const CANCELLED = new Error('The sign-in was cancelled.');

type Progress = Pick<DriverAuthFlowSnapshot, 'status' | 'message' | 'step' | 'error'>;

/** Something that runs in a profile and can be told to stop. */
interface Running {
  readonly stop: AbortController;
  /** Settles when it has left the profile. Never rejects. */
  readonly done: Promise<void>;
}

class SignIn {
  readonly id = randomUUID();
  readonly stop = new AbortController();
  done: Promise<void> = Promise.resolve();
  isOver = false;
  isAnswered = false;
  link: AntigravitySignInLink | undefined;
  /** Takes what the user pasted; throws when it is not the answer to this sign-in. */
  takeAnswer: ((link: AntigravitySignInLink, pasted: string) => Promise<void>) | undefined;
  private readonly startedAt = Date.now();
  private hasAnswer = false;
  private hint: ReturnType<typeof setTimeout> | undefined;
  private progress: Progress;

  constructor(readonly profileId: string, readonly auth: AntigravityAuthConfig) {
    this.progress = usesGoogleAccount(auth.method)
      ? { status: 'starting', message: 'Starting Antigravity.' }
      : { status: 'checking', message: 'Trying the key with Antigravity.' };
  }

  get snapshot(): DriverAuthFlowSnapshot {
    return { flowId: this.id, method: this.auth.method, startedAt: this.startedAt, ...this.progress };
  }

  private hintAfter(ms: number, message: string): void {
    clearTimeout(this.hint);
    this.hint = setTimeout(() => { this.progress = { ...this.progress, message }; }, ms);
    unrefTimer(this.hint);
  }

  programStarted(): void {
    if (this.hasAnswer) return;
    this.hintAfter(SLOW_START_MS, 'Antigravity is still starting. It unpacks itself at every start, which takes some machines longer than a minute.');
  }

  programAnswered(): void {
    if (this.hasAnswer) return;
    this.hasAnswer = true;
    clearTimeout(this.hint);
    if (!usesGoogleAccount(this.auth.method) || this.link) return;
    this.hintAfter(SLOW_PAGE_MS, 'Antigravity runs, but it is still waiting for Google. Check the network of this machine: an IPv6 connection that does not work is a common reason.');
  }

  showPage(url: string, kind: 'loopback' | 'code'): void {
    const link = parseAntigravitySignInLink(url, kind);
    if (!link) throw new AntigravityError('Antigravity named a sign-in page that is not one of Google\'s, so GoodVibes does not open it.');
    if (this.link?.url === link.url) return;
    if (this.link) throw new AntigravityError('Antigravity opened a second sign-in page, so GoodVibes stopped the sign-in. Start it again.');
    this.link = link;
    this.programAnswered();
    clearTimeout(this.hint);
    this.progress = {
      status: 'waiting',
      step: { kind: 'page', url: link.url, bringsBack: kind === 'code' ? 'code' : 'address' },
      message: kind === 'code'
        ? 'Sign in on Google\'s page. It then shows a code: paste it here.'
        : 'Sign in on Google\'s page. If your browser then shows an error for 127.0.0.1, copy the address of that page and paste it here.',
    };
  }

  /** The answer is with the program: there is nothing left for the user to do. */
  answerSent(): void {
    this.isAnswered = true;
    this.progress = { status: 'checking', message: 'Checking the sign-in.' };
  }

  finish(progress: Progress): void {
    clearTimeout(this.hint);
    this.progress = progress;
    this.isOver = true;
  }

  /** Why it took too long, from how far it came. */
  lateReason(): string {
    if (this.link) return 'The sign-in was not finished within five minutes. Start it again.';
    return this.hasAnswer
      ? 'Antigravity runs but could not reach Google within five minutes. Check the network of this machine and start the sign-in again.'
      : 'Antigravity gave no sign of life within five minutes. It does not run on this machine as it is installed.';
  }
}

/** What a failed sign-in or sign-out has to tell the user. */
function inWords(err: unknown, method: AntigravityAuthMethod): string {
  const inner = innerError(err);
  if (inner instanceof AntigravityError) return inner.message;
  const message = inner instanceof Error ? inner.message : String(inner);
  const details = inner instanceof AcpRequestError && inner.details ? ` (${inner.details})` : '';
  if (message.includes('SUBSCRIPTION_REQUIRED')) {
    return 'This Google account has no subscription that includes Antigravity. Sign in with another account, or with a key.';
  }
  if (/access_denied|denied access|cancelled/.test(message)) return 'The access was refused on Google\'s page, so nothing was signed in.';
  const code = inner instanceof AcpRequestError ? inner.code : undefined;
  const isKey = !usesGoogleAccount(method);
  if (isKey && (code === -32602 || inner instanceof ProgramSignInNeededError)) {
    return `Google does not accept the ${antigravityKeyName(method)} stored in GoodVibes: ${message}${details}`;
  }
  if (inner instanceof ProgramSignInNeededError) return 'Antigravity did not keep the sign-in. Start it again.';
  if (code === -32603 && err instanceof AcpHostError && err.stage === 'session') {
    return `The sign-in worked, but Antigravity cannot open a conversation or list its models: ${message}${details}`;
  }
  return `Antigravity could not be signed in: ${message}${details}`;
}

export class AntigravityAuthFlowManager {
  /** The last sign-in of each profile, also after its end, so that its outcome can be asked for. */
  private readonly signIns = new Map<string, SignIn>();
  private readonly signOuts = new Map<string, Running>();
  private readonly starts = new Map<string, Set<Running>>();

  constructor(private readonly host: AntigravityAuthHost) {}

  private find(flowId: string): SignIn | undefined {
    return [...this.signIns.values()].find((signIn) => signIn.id === flowId);
  }

  getFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.find(flowId)?.snapshot;
  }

  /** Runs a start that needs the profile's account. A sign-in or sign-out refuses it, or ends it. */
  async withProfile<T>(profileId: string, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signIn = this.signIns.get(profileId);
    if (this.signOuts.has(profileId)) throw new AntigravityError(SIGNING_OUT);
    if (signIn && !signIn.isOver) throw new AntigravityError(SIGNING_IN);
    const stop = new AbortController();
    const running = start(stop.signal);
    const entry: Running = { stop, done: running.then(() => {}, () => {}) };
    const inProfile = this.starts.get(profileId) ?? new Set();
    this.starts.set(profileId, inProfile.add(entry));
    try {
      return await running;
    } catch (err) {
      throw stop.signal.aborted ? stop.signal.reason : err;
    } finally {
      inProfile.delete(entry);
    }
  }

  /** Ends what is starting in the profile, then the sessions that run in it. */
  private async clearProfile(profileId: string, reason: string, stopSessions: (() => Promise<void>) | undefined): Promise<void> {
    const starts = [...this.starts.get(profileId) ?? []];
    for (const { stop } of starts) stop.abort(new AntigravityError(reason));
    await Promise.all(starts.map(({ done }) => done));
    await stopSessions?.();
  }

  private async endSignIn(profileId: string): Promise<void> {
    for (let signIn = this.signIns.get(profileId); signIn; signIn = this.signIns.get(profileId)) {
      signIn.stop.abort(CANCELLED);
      await signIn.done;
      if (this.signIns.get(profileId) === signIn) this.signIns.delete(profileId);
    }
  }

  private changed(profileId: string): void {
    try {
      this.host.onChanged(profileId);
    } catch (err) {
      console.warn(`[goodvibes] Could not pass on a change of the Antigravity account: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async startLogin(options: {
    readonly method?: string | undefined;
    readonly profileId?: string | undefined;
    readonly stopSessions?: (() => Promise<void>) | undefined;
  } = {}): Promise<DriverAuthFlowSnapshot> {
    const { method = 'oauth-personal', profileId = 'default', stopSessions } = options;
    if (!isAntigravityAuthMethod(method)) throw new AntigravityError(`Antigravity has no sign-in called "${method}".`);
    if (this.signOuts.has(profileId)) throw new AntigravityError(SIGNING_OUT);
    const auth = await this.host.authFor(method);
    await this.endSignIn(profileId);
    if (this.signOuts.has(profileId)) throw new AntigravityError(SIGNING_OUT);
    const signIn = new SignIn(profileId, auth);
    this.signIns.set(profileId, signIn);
    signIn.done = this.run(signIn, stopSessions);
    return signIn.snapshot;
  }

  private async run(signIn: SignIn, stopSessions: (() => Promise<void>) | undefined): Promise<void> {
    const { profileId, auth, stop: { signal } } = signIn;
    const limit = setTimeout(() => signIn.stop.abort(new AntigravityError(signIn.lateReason())), SIGN_IN_LIMIT_MS);
    let putBack: ReturnType<typeof keepAntigravityFiles> | undefined;
    // After a new personal sign-in, what was known belongs to an account that may no longer be there.
    let isOtherAccount = false;
    try {
      await this.clearProfile(profileId, SIGNING_IN, stopSessions);
      signal.throwIfAborted();
      putBack = keepAntigravityFiles(this.host.paths(profileId));
      const paths = await this.host.prepare(profileId, auth);
      signal.throwIfAborted();
      if (auth.method === 'oauth-personal') {
        isOtherAccount = await this.logIn(signIn, paths);
        signal.throwIfAborted();
      } else if (auth.method === 'oauth-business') {
        signIn.takeAnswer = async (link, pasted) => {
          const address = antigravityReturnAddress(link, pasted);
          signIn.answerSent();
          if (await deliverAntigravityReturn(address, signal)) return;
          signIn.stop.abort(new AntigravityError('Antigravity did not take Google\'s answer. Start the sign-in again.'));
          await signIn.done;
        };
      }
      const account = await this.host.readAccount({
        profileId,
        auth,
        signal,
        onStarted: () => signIn.programStarted(),
        onInitialized: () => signIn.programAnswered(),
        ...(auth.method === 'oauth-business' ? { onSignInLink: (url) => signIn.showPage(url, 'loopback') } : {}),
        exitError: (code) => new AntigravityError(`Antigravity ${endedWith(code)} before the sign-in was done.`),
      });
      signal.throwIfAborted();
      writeAntigravityState(paths, { signedIn: true, method: auth.method, ...account });
      signIn.finish({ status: 'signed-in' });
    } catch (err) {
      putBack?.({ withState: !isOtherAccount });
      const reason: unknown = signal.aborted ? signal.reason : err;
      signIn.finish(reason === CANCELLED ? { status: 'cancelled' } : { status: 'failed', error: inWords(reason, auth.method) });
    } finally {
      clearTimeout(limit);
      this.changed(profileId);
    }
  }

  /**
   * The personal sign-in is a run of its own, which shows a page and reads the code from its input.
   * Returns whether `agy` is signed in now; it is not when the run was stopped.
   */
  private async logIn(signIn: SignIn, paths: AntigravityProfilePaths): Promise<boolean> {
    const { signal } = signIn.stop;
    const cwd = mkdtempSync(join(tmpdir(), 'gv-agy-login-'));
    let program: AcpSubprocessLike | undefined;
    const end = (): void => { if (program) void stopProgram(program); };
    try {
      signIn.programStarted();
      const running = this.host.spawn(paths, signIn.auth, cwd, true);
      program = running;
      signal.addEventListener('abort', end, { once: true });
      signIn.takeAnswer = async (link, pasted) => {
        const line = lineForAntigravityLogin(link, pasted);
        if (!line) throw new AntigravityError('That is neither the code Google shows nor the address of the page that shows it. Copy it again.');
        signIn.answerSent();
        try {
          running.stdin.write(`${line}\n`);
          await running.stdin.flush?.();
        } catch {
          signIn.stop.abort(new AntigravityError('Antigravity was gone before it got the code. Start the sign-in again.'));
          await signIn.done;
        }
      };
      let lastWords = '';
      const read = (line: string): void => {
        if (!line) return;
        signIn.programAnswered();
        const page = /https:\/\/accounts\.google\.com\/\S*/.exec(line)?.[0];
        if (!page) {
          lastWords = `${lastWords}\n${line}`.slice(-2_000);
          return;
        }
        try {
          signIn.showPage(page, 'code');
        } catch (err) {
          signIn.stop.abort(err);
        }
      };
      const output = Promise.all([readLines(running.stdout, read), running.stderr && readLines(running.stderr, read)]);
      const code = await running.exited;
      if (code === 0 || signal.aborted) return code === 0;
      await Promise.race([output, new Promise((resolve) => { unrefTimer(setTimeout(resolve, LAST_WORDS_MS)); })]);
      if (/SUBSCRIPTION_REQUIRED|access_denied|denied access|cancelled/.test(lastWords)) throw new Error(lastWords);
      const words = lastWords.trim().split('\n').at(-1)?.slice(0, 300);
      throw new AntigravityError(`Antigravity ${endedWith(code)}, so it is not signed in.${words ? ` It said: ${words}` : ''}`);
    } finally {
      signal.removeEventListener('abort', end);
      signIn.takeAnswer = undefined;
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  async submitCode(flowId: string, pasted: string): Promise<DriverAuthFlowSnapshot> {
    const signIn = this.find(flowId);
    if (!signIn) throw new AntigravityError('This sign-in no longer exists. Start a new one.');
    if (signIn.isOver) throw new AntigravityError('This sign-in is over. Start a new one.');
    if (signIn.isAnswered) throw new AntigravityError('The answer is already being checked.');
    if (!signIn.link || !signIn.takeAnswer) throw new AntigravityError('Google\'s page is not there yet. Wait until it is shown, then sign in on it.');
    await signIn.takeAnswer(signIn.link, pasted);
    return signIn.snapshot;
  }

  /** False when there is nothing to cancel. Otherwise the profile is as it was before the sign-in. */
  async cancel(flowId: string): Promise<boolean> {
    const signIn = this.find(flowId);
    if (!signIn || signIn.isOver) return false;
    signIn.stop.abort(CANCELLED);
    await signIn.done;
    return signIn.snapshot.status === 'cancelled';
  }

  async logout(profileId: string, stopSessions?: () => Promise<void>): Promise<void> {
    if (this.signOuts.has(profileId)) throw new AntigravityError('Antigravity is already being signed out.');
    const stop = new AbortController();
    let settle!: () => void;
    const done = new Promise<void>((resolve) => { settle = resolve; });
    this.signOuts.set(profileId, { stop, done });
    try {
      await this.endSignIn(profileId);
      await this.clearProfile(profileId, SIGNING_OUT, stopSessions);
      stop.signal.throwIfAborted();
      // The sign-out is for the method the profile is set to, whether or not its key is still there.
      const settings = readAntigravitySettings(this.host.paths(profileId)) ?? { method: 'oauth-personal' };
      const keyName = antigravityKeyName(settings.method);
      const auth = { ...settings, apiKey: keyName && await this.host.readKey(keyName) };
      const paths = await this.host.prepare(profileId, auth);
      await this.askToSignOut(paths, auth, stop.signal);
      removeAntigravityState(paths);
    } finally {
      this.signOuts.delete(profileId);
      settle();
      this.changed(profileId);
    }
  }

  private async askToSignOut(paths: AntigravityProfilePaths, auth: AntigravityAuthConfig, stopped: AbortSignal): Promise<void> {
    const cwd = mkdtempSync(join(tmpdir(), 'gv-agy-logout-'));
    const signal = AbortSignal.any([stopped, AbortSignal.timeout(SIGN_OUT_LIMIT_MS)]);
    let program: AcpSubprocessLike | undefined;
    const end = (): void => { if (program) void stopProgram(program); };
    signal.addEventListener('abort', end, { once: true });
    try {
      signal.throwIfAborted();
      const running = this.host.spawn(paths, auth, cwd, false);
      program = running;
      if (running.stderr) void readLines(running.stderr, () => {});
      const send = (id: number, method: string, params: unknown): void => {
        running.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        void running.stdin.flush?.();
      };
      send(1, 'initialize', acpInitializeParams({ version: GOODVIBES_VERSION, readsFiles: false, promptSuggestions: false }));
      let failure: string | undefined = 'It ended before it had signed out.';
      await readLines(running.stdout, (line) => {
        const { id, result, error } = parseAnswer(line);
        if (id !== 1 && id !== 2) return;
        if (error) {
          failure = `It says: ${String(error['message']).slice(0, 300)}`;
          return true;
        }
        if (id === 2) {
          failure = undefined;
          return true;
        }
        if (!asRecord(asRecord(result?.['agentCapabilities'])?.['auth'])?.['logout']) {
          failure = 'This version has no sign-out. Update Antigravity and try again.';
          return true;
        }
        send(2, 'logout', {});
        return;
      });
      if (failure === undefined) return;
      throw new AntigravityError(`Antigravity is still signed in. ${signal.aborted && !stopped.aborted
        ? `It did not answer within ${SIGN_OUT_LIMIT_MS / 1_000} seconds.`
        : failure}`);
    } finally {
      signal.removeEventListener('abort', end);
      if (program) await stopProgram(program);
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** Ends everything that runs in any profile, and waits for it. */
  async dispose(): Promise<void> {
    const running = [
      ...this.signIns.values(),
      ...this.signOuts.values(),
      ...[...this.starts.values()].flatMap((inProfile) => [...inProfile]),
    ];
    for (const { stop } of running) stop.abort(CANCELLED);
    await Promise.all(running.map(({ done }) => done));
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function parseAnswer(line: string): {
  readonly id?: unknown;
  readonly result?: Record<string, unknown> | undefined;
  readonly error?: Record<string, unknown> | undefined;
} {
  try {
    const message = asRecord(JSON.parse(line));
    return { id: message?.['id'], result: asRecord(message?.['result']), error: asRecord(message?.['error']) };
  } catch {
    return {};
  }
}
