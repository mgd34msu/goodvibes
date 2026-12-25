/**
 * Signing in to Claude Code and out of it, by running the user's own `claude auth`. Claude Code keeps
 * its credentials to itself: GoodVibes sees the link of the sign-in page, passes on a pasted code, and
 * otherwise goes by exit codes and by what `claude auth status` says.
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isSignInOver, unrefTimer, type SignInMethod } from '@goodvibes/contracts';
import {
  resolveHarnessBinary,
  resolvePathPreservingSymlinksBeforeDotDot,
  resolveSafeProbeCwd,
  runCommand,
  sanitizeDriverErrorText,
  spawnExternalProgram,
  type DriverAuthFlowSnapshot,
  type DriverAuthStatus,
} from '@goodvibes/driver-core';
import { listGoodVibesProductHomes, stopChildGracefully, type ContainedProcessHandle } from '@goodvibes/sandbox';
import { asPlainRecord } from './approval-guard.ts';
import { buildClaudeCodeEnv, type ClaudeEnv } from './claude-settings.ts';
import { answeredWithin } from './launch.ts';

/** A Claude subscription, an Anthropic Console account, and a company's single sign-on. */
export const CLAUDE_AUTH_METHODS = ['claudeai', 'console', 'sso'] as const;
export type ClaudeAuthMethod = (typeof CLAUDE_AUTH_METHODS)[number];
export const CLAUDE_SIGN_IN_METHODS: readonly (SignInMethod & { readonly id: ClaudeAuthMethod })[] = [
  { id: 'claudeai', label: 'Claude subscription' },
  { id: 'console', label: 'Anthropic Console', description: 'Billed by use' },
  { id: 'sso', label: 'Single sign-on', description: 'The sign-in of your company' },
];

export type ClaudeCommandRunner = (
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string>; readonly timeoutMs: number; readonly maxOutputBytes: number },
) => Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string; readonly timedOut: boolean }>;

type SignInProgram = Pick<ContainedProcessHandle, 'stdin' | 'stdout' | 'stderr' | 'exited' | 'kill'>;

export type ClaudeAuthSpawnFn = (
  argv: readonly string[],
  opts: { readonly cwd: string; readonly env: Record<string, string> },
) => SignInProgram;

const ANSWER_TIMEOUT_MS = 30_000;
const MAX_ANSWER_BYTES = 64 * 1024;
const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** How long the outcome of a sign-in can still be asked for. */
const OUTCOME_KEPT_MS = 5 * 60_000;
/** Claude Code prints its link before the browser command has said which page it opened. */
const OPENED_PAGE_WAIT_MS = 1_000;
const LAST_WORDS_MS = 500;
const STOP_GRACE_MS = 3_000;
const LONGEST_CODE = 4_096;
const MAX_LINK_LENGTH = 16_384;
const MAX_ERROR_LENGTH = 512;
/** The end of an unfinished line, long enough for any link that is taken. */
const KEPT_LINE_LENGTH = 2 * MAX_LINK_LENGTH;

/**
 * The folder of a named profile's Claude Code. The default profile has none: with `CLAUDE_CONFIG_DIR`
 * set, Claude Code would not find the sign-in it keeps in the keychain of a Mac. Below GoodVibes' own
 * folders a sandbox could not open it without opening those, so it goes to the user's cache instead.
 */
export function resolveClaudeProfileDir(
  stateDir: string | undefined,
  profileId?: string,
  options?: { readonly create?: boolean | undefined },
): string | undefined {
  const clean = profileId?.trim();
  if (!clean || clean === 'default' || !stateDir?.trim()) {
    return undefined;
  }
  const digest = createHash('sha256').update(clean).digest('hex').slice(0, 32);
  const resolvedState = resolvePathPreservingSymlinksBeforeDotDot(stateDir.trim());
  const home = homedir();
  const gvHomes = listGoodVibesProductHomes(home).map((h) => resolvePathPreservingSymlinksBeforeDotDot(h));
  const insideGoodVibes = gvHomes.some((gvRoot) => {
    const relToGv = relative(gvRoot, resolvedState);
    return relToGv === '' || (relToGv !== '..' && !relToGv.startsWith(`..${sep}`) && !isAbsolute(relToGv));
  });
  const dir = insideGoodVibes && home
    ? resolve(join(home, '.cache', 'goodvibes-harness-profiles', 'claude', digest))
    : resolve(join(resolvedState, 'providers', 'claude', digest));
  if (options?.create !== false) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return dir;
}

/** The link when it leads to one of Anthropic's own sign-in pages, else null. */
export function claudeSignInLink(value: string): string | null {
  const link = value.trim();
  if (link.length > MAX_LINK_LENGTH || /[\s\p{Cc}]/u.test(link) || !URL.canParse(link)) return null;
  const { protocol, username, password, hostname, href } = new URL(link);
  const isAnthropic = ['claude.ai', 'claude.com', 'anthropic.com'].some((host) => hostname === host || hostname.endsWith(`.${host}`));
  return protocol === 'https:' && !username && !password && isAnthropic ? href : null;
}

interface ClaudeAuthCommandOptions {
  readonly binaryPath?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  readonly env?: ClaudeEnv | undefined;
  readonly runImpl?: ClaudeCommandRunner | undefined;
}

const runOnThisMachine: ClaudeCommandRunner = async (argv, { cwd, env, timeoutMs }) => {
  const { exitCode, stdout, stderr, stopped } = await runCommand(argv, { cwd, env, timeoutMs });
  return { exitCode, stdout, stderr, timedOut: stopped !== undefined };
};

function claudeBinary(options: Pick<ClaudeAuthCommandOptions, 'binaryPath' | 'env'>): string {
  return options.binaryPath ?? resolveHarnessBinary('claude', { env: options.env }) ?? 'claude';
}

async function runAuthCommand(args: readonly string[], options: ClaudeAuthCommandOptions): ReturnType<ClaudeCommandRunner> {
  const env = buildClaudeCodeEnv(options.env ?? process.env, options.claudeConfigDir);
  return (options.runImpl ?? runOnThisMachine)([claudeBinary(options), 'auth', ...args], {
    cwd: resolveSafeProbeCwd(env['HOME'] ?? homedir()),
    env,
    timeoutMs: ANSWER_TIMEOUT_MS,
    maxOutputBytes: MAX_ANSWER_BYTES,
  });
}

function told(raw: unknown): string {
  return sanitizeDriverErrorText(raw, MAX_ERROR_LENGTH);
}

/** Who Claude Code says is signed in. Whatever goes wrong counts as signed out, with the reason. */
export async function checkClaudeAuthStatus(options: ClaudeAuthCommandOptions = {}): Promise<DriverAuthStatus> {
  const signedOut = (detail?: string): DriverAuthStatus => ({
    driverId: 'claude-code',
    loggedIn: false,
    supported: true,
    ...(detail ? { detail } : {}),
  });
  try {
    const { exitCode, stdout, stderr, timedOut } = await runAuthCommand(['status', '--json'], options);
    if (timedOut) return signedOut(`Claude Code did not say within ${ANSWER_TIMEOUT_MS / 1_000} seconds whether it is signed in.`);
    let answer: Readonly<Record<string, unknown>> | null = null;
    try {
      answer = asPlainRecord(JSON.parse(stdout));
    } catch {
      // Something else was printed, and what that means is on stderr.
    }
    if (exitCode === 0 && answer?.['loggedIn'] === true) {
      const { email, subscriptionType, planLabel } = answer;
      return {
        driverId: 'claude-code',
        loggedIn: true,
        supported: true,
        ...(typeof email === 'string' ? { email } : {}),
        ...(typeof subscriptionType === 'string' ? { subscriptionType } : {}),
        ...(typeof planLabel === 'string' ? { planLabel } : {}),
      };
    }
    // An answer that says "signed out" needs no reason.
    if (answer?.['loggedIn'] === false) return signedOut();
    return signedOut(told(stderr) || `The sign-in check of Claude Code ended with exit code ${exitCode}.`);
  } catch (err) {
    return signedOut(told(err));
  }
}

export async function logoutClaudeAuth(
  options: ClaudeAuthCommandOptions = {},
): Promise<{ readonly ok: boolean; readonly detail?: string | undefined }> {
  try {
    const { exitCode, stderr, timedOut } = await runAuthCommand(['logout'], options);
    if (timedOut) return { ok: false, detail: `Claude Code did not finish signing out within ${ANSWER_TIMEOUT_MS / 1_000} seconds.` };
    if (exitCode === 0) return { ok: true, detail: 'Claude Code is signed out.' };
    return { ok: false, detail: told(stderr) || `Claude Code could not sign out (exit code ${exitCode}).` };
  } catch (err) {
    return { ok: false, detail: told(err) };
  }
}

/** The sign-in page hands its result to a port of this machine, so there is no code to paste. */
function comesBackByItself(link: string): boolean {
  const back = new URL(link).searchParams.get('redirect_uri');
  return back !== null && URL.canParse(back) && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(back).hostname);
}

/** The links of a printed text. One that reaches its end is left out while more of the line may come. */
function printedLinks(text: string, isComplete: boolean): readonly string[] {
  const plain = text
    // A link behind a text: the address is part of the escape sequence.
    .replace(/\x1b\]8;[^;\x07\x1b]*;([^\x07\x1b]*)(?:\x07|\x1b\\)/g, ' $1 ')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g, ' ');
  return [...plain.matchAll(/https:\/\/[^\s\p{Cc}<>"'`]+/gu)]
    .filter((match) => isComplete || match.index + match[0].length < plain.length)
    .map((match) => match[0].replace(/[.,;:!?)\]}]+$/u, ''));
}

/**
 * Stands in for the browser on this machine: it notes the page Claude Code opens, which GoodVibes then
 * shows. The finished file is moved into the watched folder and nothing else happens there: of changes
 * that follow each other closely, only the first is reported.
 */
const BROWSER_SCRIPT = '#!/bin/sh\ncd "${0%/*}" && printf \'%s\' "$1" > page && mv page opened/page\n';
const OPENED_FOLDER = 'opened';

const WHAT_TO_DO = {
  starting: 'Claude Code is getting its sign-in page ready.',
  signIn: 'Sign in on the page. It tells Claude Code by itself when you are done.',
  pasteCode: 'Sign in on the page, then paste the code it shows.',
  codeSent: 'Claude Code is checking the code.',
  ending: 'Checking whether Claude Code is signed in.',
};

const DISPOSED = 'GoodVibes is stopping: sign-ins to Claude Code are disposed of.';

/** One `claude auth login`, from its start until it is known what came of it. */
class SignIn {
  snapshot: DriverAuthFlowSnapshot;
  private readonly reading = new AbortController();
  private readonly expiry: ReturnType<typeof setTimeout>;
  private watcher: FSWatcher | undefined;
  private printed: string | undefined;
  private printedTimer: ReturnType<typeof setTimeout> | undefined;
  private complaint = '';
  private hasShownPage = false;
  private isCodeSent = false;
  private hasEnded = false;
  private stopping: Promise<void> | undefined;

  constructor(readonly profileKey: string, private readonly input: {
    readonly flowId: string;
    readonly method: ClaudeAuthMethod;
    readonly program: SignInProgram;
    readonly folder: string;
    /** The browser script is in the folder, and the page it notes comes before a printed one. */
    readonly hasBrowser: boolean;
    readonly check: () => Promise<DriverAuthStatus>;
    /** The program is gone; the account can be another one now, even after a failure. */
    readonly onEnded: () => void;
    readonly onOutcome: () => void;
  }) {
    const { flowId, method, program, hasBrowser } = input;
    this.snapshot = { flowId, method, status: 'starting', message: WHAT_TO_DO.starting, startedAt: Date.now() };
    this.expiry = setTimeout(() => {
      void this.stop('failed', `The sign-in was not finished within ${SIGN_IN_TIMEOUT_MS / 60_000} minutes. Start it again.`);
    }, SIGN_IN_TIMEOUT_MS);
    unrefTimer(this.expiry);
    if (hasBrowser) this.watchForPage();
    const read = Promise.all([
      this.read(program.stdout, () => {}),
      this.read(program.stderr, (part) => { this.complaint = (this.complaint + part).slice(-KEPT_LINE_LENGTH); }),
    ]);
    void this.judge(read);
  }

  get isOver(): boolean {
    return isSignInOver({ state: this.snapshot.status });
  }

  // --- The link ------------------------------------------------------------------------------------

  private watchForPage(): void {
    const lost = (): void => {
      this.watcher?.close();
      this.watcher = undefined;
      if (this.printed !== undefined) this.show(this.printed, true);
    };
    try {
      this.watcher = watch(join(this.input.folder, OPENED_FOLDER), () => this.lookForPage());
      this.watcher.on('error', lost);
    } catch {
      lost();
    }
    this.lookForPage();
  }

  private lookForPage(): void {
    let page: string;
    try {
      page = readFileSync(join(this.input.folder, OPENED_FOLDER, 'page'), 'utf8');
    } catch {
      return;
    }
    const link = claudeSignInLink(page);
    if (link !== null) this.show(link, !comesBackByItself(link));
  }

  private notePrinted(link: string): void {
    if (this.printed !== undefined) return;
    this.printed = link;
    if (!this.watcher) {
      this.show(link, true);
      return;
    }
    this.printedTimer = setTimeout(() => this.show(link, true), OPENED_PAGE_WAIT_MS);
    unrefTimer(this.printedTimer);
  }

  /** The user may have the first page open already, so a later link does not take its place. */
  private show(url: string, acceptsCode: boolean): void {
    if (this.isOver || this.hasShownPage) return;
    this.hasShownPage = true;
    this.snapshot = {
      ...this.snapshot,
      status: 'waiting',
      step: { kind: 'page', url, ...(acceptsCode ? { bringsBack: 'code' } : {}) },
      message: acceptsCode ? WHAT_TO_DO.pasteCode : WHAT_TO_DO.signIn,
    };
  }

  private checking(message: string): void {
    const { flowId, method, startedAt } = this.snapshot;
    this.snapshot = { flowId, method, startedAt, status: 'checking', message };
  }

  private async read(stream: ReadableStream<Uint8Array> | undefined, keep: (part: string) => void): Promise<void> {
    if (!stream) return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const cancel = (): void => { reader.cancel().catch(() => {}); };
    this.reading.signal.addEventListener('abort', cancel, { once: true });
    let line = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        const part = done ? decoder.decode() : decoder.decode(value, { stream: true });
        keep(part);
        line += part;
        const start = line.lastIndexOf('\n') + 1;
        for (const [text, isComplete] of [[line.slice(0, start), true], [line.slice(start), done]] as const) {
          const link = printedLinks(text, isComplete).map(claudeSignInLink).find((found) => found !== null);
          if (link) this.notePrinted(link);
        }
        line = line.slice(start).slice(-KEPT_LINE_LENGTH);
        if (done) return;
      }
    } catch {
      // The pipe broke with the program, whose end says what came of it.
    } finally {
      this.reading.signal.removeEventListener('abort', cancel);
    }
  }

  // --- The code ------------------------------------------------------------------------------------

  async submit(pasted: string): Promise<DriverAuthFlowSnapshot> {
    if (this.isCodeSent) throw new Error('Claude Code already has a code for this sign-in.');
    if (this.isOver) throw new Error('This sign-in is already over. Start it again.');
    const { step } = this.snapshot;
    if (step?.kind !== 'page' || !step.bringsBack) throw new Error('This sign-in does not take a code at the moment.');
    const code = pasted.trim();
    if (!code || code.length > LONGEST_CODE || /\s/u.test(code)) {
      throw new Error('Paste the code as the sign-in page shows it: in one piece and without spaces.');
    }
    const { stdin } = this.input.program;
    if (!stdin) throw new Error('The code did not reach Claude Code: its stdin pipe is unavailable.');
    this.isCodeSent = true;
    try {
      await stdin.write(`${code}\n`);
      await stdin.flush?.();
    } catch (err) {
      // It has not arrived, so the user can send it again.
      this.isCodeSent = false;
      throw err;
    }
    if (!this.isOver) this.checking(WHAT_TO_DO.codeSent);
    return this.snapshot;
  }

  // --- The end -------------------------------------------------------------------------------------

  private async judge(read: Promise<unknown>): Promise<void> {
    const exitCode = await this.input.program.exited.catch(() => -1);
    // Its last words can still be on their way, and something it started can hold the pipe open.
    await answeredWithin(LAST_WORDS_MS, read);
    this.cleanUp();
    this.ended();
    if (this.isOver) return;
    const complaint = this.complaint.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/https:\/\/\S+/g, '').replace(/\s+/g, ' ').trim();
    const reason = complaint ? ` It said: ${complaint}` : '';
    if (!this.hasShownPage) {
      this.settle('failed', `Claude Code ended before it had a sign-in page to show.${reason}`);
      return;
    }
    if (exitCode !== 0) {
      this.settle('failed', `The sign-in to Claude Code did not succeed.${reason}`);
      return;
    }
    this.checking(WHAT_TO_DO.ending);
    const { loggedIn, detail } = await this.input.check();
    if (loggedIn) this.settle('signed-in');
    else this.settle('failed', `The sign-in ended, but Claude Code is still signed out.${detail ? ` ${detail}` : ''}`);
  }

  private settle(status: 'signed-in' | 'failed' | 'cancelled', error?: string): void {
    if (this.isOver) return;
    const { flowId, method, startedAt } = this.snapshot;
    this.snapshot = { flowId, method, status, startedAt, ...(error !== undefined ? { error: told(error) } : {}) };
    this.input.onOutcome();
  }

  /** Ends a sign-in that is under way; false when it was over or being ended already. */
  async stop(status: 'failed' | 'cancelled', error?: string): Promise<boolean> {
    if (this.stopping || this.isOver) {
      await this.stopping;
      return false;
    }
    this.settle(status, error);
    this.quieten();
    this.stopping = stopChildGracefully(this.input.program, { graceMs: STOP_GRACE_MS })
      .catch(() => {})
      .then(() => {
        this.cleanUp();
        this.ended();
      });
    await this.stopping;
    return true;
  }

  private ended(): void {
    if (this.hasEnded) return;
    this.hasEnded = true;
    this.input.onEnded();
  }

  private quieten(): void {
    clearTimeout(this.expiry);
    clearTimeout(this.printedTimer);
    this.watcher?.close();
    this.watcher = undefined;
  }

  /** Only once the program is gone: one that still has something to say would break off at a closed pipe. */
  private cleanUp(): void {
    this.quieten();
    this.reading.abort();
    removeFolder(this.input.folder);
  }
}

function removeFolder(folder: string): void {
  try {
    rmSync(folder, { recursive: true, force: true });
  } catch {
    // It holds at most a link that is no longer good for anything.
  }
}

interface ClaudeLoginInput {
  readonly method?: string | undefined;
  readonly profileId?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  /** The browser is on another device, so a page cannot return to this one. */
  readonly remote?: boolean | undefined;
  /** Ends the conversations that run on the account which is about to change. */
  readonly stopSessions?: (() => Promise<void>) | undefined;
}

export class ClaudeAuthFlowManager {
  private readonly signIns = new Map<string, SignIn>();
  private readonly profileLocks = new Map<string, Promise<void>>();
  private disposed = false;

  constructor(private readonly options: {
    readonly binaryPath?: string | undefined;
    readonly stateDir?: string | undefined;
    readonly env?: ClaudeEnv | undefined;
    readonly runImpl?: ClaudeCommandRunner | undefined;
    readonly spawnImpl?: ClaudeAuthSpawnFn | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    /** Once per sign-in, whatever came of it, but not while GoodVibes stops. */
    readonly onChanged?: ((profileId?: string) => void) | undefined;
  } = {}) {}

  getFlow(flowId: string): DriverAuthFlowSnapshot | undefined {
    return this.signIns.get(flowId)?.snapshot;
  }

  private assertNotDisposed(): void {
    if (this.disposed) throw new Error(DISPOSED);
  }

  /** Two sign-ins at once would write to the same profile. */
  private async withProfileLock<T>(profileKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.profileLocks.get(profileKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const chained = prev.then(() => gate);
    this.profileLocks.set(profileKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.profileLocks.get(profileKey) === chained) {
        this.profileLocks.delete(profileKey);
      }
    }
  }

  async startLogin(input: ClaudeLoginInput = {}): Promise<DriverAuthFlowSnapshot> {
    this.assertNotDisposed();
    const wanted = input.method?.trim() || 'claudeai';
    const method = CLAUDE_AUTH_METHODS.find((known) => known === wanted);
    if (!method) throw new Error(`Claude Code has no sign-in called "${wanted}". It has: ${CLAUDE_AUTH_METHODS.join(', ')}.`);
    const profileKey = input.profileId?.trim() || 'default';
    return this.withProfileLock(profileKey, async () => {
      this.assertNotDisposed();
      const earlier = [...this.signIns.values()].filter((signIn) => signIn.profileKey === profileKey);
      await Promise.all(earlier.map((signIn) => signIn.stop('cancelled')));
      await input.stopSessions?.();
      this.assertNotDisposed();
      return this.open(profileKey, method, input);
    });
  }

  private open(profileKey: string, method: ClaudeAuthMethod, input: ClaudeLoginInput): DriverAuthFlowSnapshot {
    const { env = process.env, stateDir, runImpl, spawnImpl, platform = process.platform } = this.options;
    const claudeConfigDir = input.claudeConfigDir ?? resolveClaudeProfileDir(stateDir, input.profileId);
    const binaryPath = claudeBinary(this.options);
    const flowId = `claude_auth_${randomUUID()}`;
    const folder = mkdtempSync(join(tmpdir(), 'goodvibes-claude-sign-in-'));
    let program: SignInProgram;
    const hasBrowser = !input.remote && platform !== 'win32';
    try {
      const browser = join(folder, 'browser');
      if (hasBrowser) {
        mkdirSync(join(folder, OPENED_FOLDER));
        writeFileSync(browser, BROWSER_SCRIPT, { mode: 0o700 });
      }
      const opts = {
        cwd: folder,
        // `true` opens nothing: the page belongs into the user's browser, not into one of this machine.
        env: buildClaudeCodeEnv(env, claudeConfigDir, { BROWSER: hasBrowser ? browser : 'true' }),
      };
      const argv = [binaryPath, 'auth', 'login', `--${method}`];
      program = spawnImpl
        ? spawnImpl(argv, opts)
        : spawnExternalProgram(argv, { ...opts, driverId: 'claude-code', stdin: 'pipe', stateDir });
    } catch (err) {
      removeFolder(folder);
      throw err;
    }
    const signIn = new SignIn(profileKey, {
      flowId,
      method,
      program,
      folder,
      hasBrowser,
      check: () => checkClaudeAuthStatus({ binaryPath, claudeConfigDir, env, runImpl }),
      onEnded: () => {
        if (this.disposed) return;
        try {
          this.options.onChanged?.(input.profileId);
        } catch {
          // The sign-in goes on whatever GoodVibes does with the news.
        }
      },
      onOutcome: () => {
        unrefTimer(setTimeout(() => this.signIns.delete(flowId), OUTCOME_KEPT_MS));
      },
    });
    this.signIns.set(flowId, signIn);
    return signIn.snapshot;
  }

  async submitCode(flowId: string, pasted: string): Promise<DriverAuthFlowSnapshot> {
    this.assertNotDisposed();
    const signIn = this.signIns.get(flowId);
    if (!signIn) throw new Error('This sign-in is not known any more. Start it again.');
    return signIn.submit(pasted);
  }

  async cancel(flowId: string): Promise<boolean> {
    return await this.signIns.get(flowId)?.stop('cancelled') ?? false;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const stopAll = (): Promise<unknown> => Promise.all([...this.signIns.values()].map((signIn) => signIn.stop('cancelled')));
    for (;;) {
      await stopAll();
      const pendingLocks = [...this.profileLocks.values()];
      if (pendingLocks.length === 0) break;
      // A start that waits here finds the manager disposed; one that had begun is stopped with the next round.
      await Promise.allSettled(pendingLocks);
    }
    await stopAll();
    this.signIns.clear();
  }
}
