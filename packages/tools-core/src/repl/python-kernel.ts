import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { firstChars, unrefTimer, type PermissionMode } from '@goodvibes/contracts';
import type { PolicyDecision, PolicyGate, PolicyRequest } from '@goodvibes/policy';
import {
  afterAwake,
  askGitBeforehand,
  carryOverNewFiles,
  freeMemory,
  IncomingMessage,
  memoryBelow,
  readPieces,
  sessionFolder,
  spawnContainedProcess,
  stopChildGracefully,
  temporaryPath,
  type ContainedProcessHandle,
  type ContainedProcessOptions,
  type TooLargeMessage,
} from '@goodvibes/sandbox';
import { parseJsonExactly } from '@goodvibes/redaction';
import { ChatMemoryHere, type ChatMemory } from '../chat-memory.ts';
import { toolFailureText } from '../exec-format.ts';
import {
  MAX_EXEC_OUTPUT_BYTES,
  resolveToolContainment,
  type CoreToolDefinition,
  type ToolExecutionContext,
  type ToolRegistry,
} from '../index.ts';
import { LongAnswer } from '../tool-result-truncation.ts';
import { resolveWorkspaceRoots } from '../multi-workspace.ts';
import { ScriptCalls, type CardTurn, type ScriptCall } from '../script-calls.ts';
import { ScriptClock } from '../script-clock.ts';
import { keepScriptFiles } from '../tool-files.ts';
import { parseToolInput } from '../tool-input.ts';
import { ownToolName } from '../tool-names.ts';
import {
  applyPythonPtcUpdatedInput,
  resolveDesiredPythonPtcPosture,
  whyNewProgram,
  type PythonPtcSecurityPosture,
} from './python-kernel-helpers.ts';
import { PTC_FRAME_PREFIX, PYTHON_PTC_KERNEL_BOOTSTRAP } from './python-kernel-script.ts';
import { PYTHON_PASSING } from './python-passing.ts';
import { notPassedOn, partlyGone, partlyGoneNow, PythonVariables, ranWithoutNetwork, type PythonProgram, type WhyGone } from './python-variables.ts';

// ---------------------------------------------------------------------------
// Persistent Python PTC Kernel
// ---------------------------------------------------------------------------

export { PTC_FRAME_PREFIX };
export const DEFAULT_PTC_EVAL_TIMEOUT_MS = 60_000;

const FORBIDDEN_RECURSIVE_TOOLS = new Set(['python_ptc', 'codemode']);

/** How long what the script has started and left running may hold up the end of its output. */
const LEFT_RUNNING_MS = 250;
/** For what a script holds back itself. The rest is in the pipe. In the middle of something that Python doesn't interrupt it never comes. */
const PASSES_ON_WITHIN_MS = 250;
const ABORTED = 'Python PTC execution aborted.';
/** While no script runs, other programs of the computer can need the memory. */
const LOOKS_AT_MEMORY_MS = 60_000;
/** As long as the longest script may take. What a script has made can run code of its own when it is passed on, and that may never end. */
const VARIABLES_GO_WITHIN_MS = 300_000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PythonPtcPolicyDecision = PolicyDecision & {
  /** The user was asked and said no. */
  readonly deniedByUser?: true | undefined;
  readonly deniedWhy?: string | undefined;
  /** The call itself can't work, so nobody was asked; `reason` says why. */
  readonly cannotWork?: true | undefined;
  /** The user approved exactly this call. */
  readonly confirmedByUser?: true | undefined;
  readonly updatedInput?: Readonly<Record<string, unknown>> | undefined;
};

export type PythonPtcPolicyEvaluator = (
  request: PolicyRequest,
  /** For one that shows the card itself. */
  cardTurn: CardTurn,
) => Promise<PythonPtcPolicyDecision> | PythonPtcPolicyDecision;

export type PythonPtcPolicyAskHandler = (
  request: PolicyRequest,
  decision: Extract<PolicyDecision, { readonly action: 'ask' }>,
) => Promise<boolean> | boolean;

export type PythonPtcSpawnProcessFn = (
  argv: readonly string[],
  options: ContainedProcessOptions,
) => ContainedProcessHandle;

export interface PythonPtcKernelManagerOptions {
  readonly registry: ToolRegistry;
  readonly policyGate?: PolicyGate | undefined;
  readonly policyCheck?: PythonPtcPolicyEvaluator | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly permissionMode?: PermissionMode | ((sessionId: string) => PermissionMode) | undefined;
  readonly onPolicyAsk?: PythonPtcPolicyAskHandler | undefined;
  /** Knows which programs of which chats have variables, also after a restart. */
  readonly memory?: ChatMemory | undefined;
  /** Default to what the system says. */
  readonly freeMemory?: (() => number) | undefined;
  readonly memoryBelow?: ((pid: number) => Promise<number>) | undefined;
  readonly defaultEvalTimeoutMs?: number | undefined;
  readonly pythonBin?: string | undefined;
  /** Defaults to `spawnContainedProcess` from `@goodvibes/sandbox`. */
  readonly spawnProcess?: PythonPtcSpawnProcessFn | undefined;
  /** The folder a session's commands have as `/tmp`. */
  readonly folderOf?: ((sessionId: string) => string | undefined) | undefined;
  readonly clock?: (() => number) | undefined;
}

export interface PythonPtcEvalInput {
  readonly code: string;
  readonly bindings?: Readonly<Record<string, unknown>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly requireSandbox?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
  /** Called for each tool call of the script, for what gets the files it brings. */
  readonly filesOfNextCall?: (() => NonNullable<ToolExecutionContext['passFiles']>) | undefined;
}

export interface PythonPtcEvalResult {
  readonly ok: boolean;
  /**
   * What the script and the programs it started printed, also when it was stopped, and below it what it returned. Of a long
   * one there is the beginning and the end, and where all of it is.
   */
  readonly output: string;
  /** What it returned. A long one is only in the output. */
  readonly result?: unknown;
  readonly error?: string | undefined;
  readonly toolCalls: number;
  readonly backend: 'local-contained';
  readonly timedOut?: boolean | undefined;
  readonly aborted?: boolean | undefined;
}

/** How a script ended, before all of its output is there. */
type ScriptEnd = Omit<PythonPtcEvalResult, 'output' | 'backend'>;

const notRun = (error: string, isAborted = false): PythonPtcEvalResult => ({
  ok: false,
  output: '',
  error,
  toolCalls: 0,
  backend: 'local-contained',
  ...(isAborted ? { aborted: true } : {}),
});

export interface PythonPtcSessionInfo {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly backend: 'local-contained';
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly evalCount: number;
  readonly toolCallCount: number;
  readonly alive: boolean;
}

interface PendingEvalWaiter {
  readonly id: number;
  readonly ctx: ToolExecutionContext;
  readonly calls: ScriptCalls;
  readonly filesOfNextCall: PythonPtcEvalInput['filesOfNextCall'];
  hostToolCalls: number;
  readonly limit: ScriptClock;
  readonly resolve: (end: ScriptEnd) => void;
  readonly reject: (err: Error) => void;
  readonly cleanup: () => void;
}

interface LocalKernelSession {
  readonly kind: 'local-contained';
  readonly key: string;
  readonly program: PythonProgram;
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly posture: PythonPtcSecurityPosture;
  readonly evalFramePrefix: string;
  readonly toolFramePrefix: string;
  readonly handle: ContainedProcessHandle;
  readonly createdAt: number;
  lastUsedAt: number;
  evalCount: number;
  toolCallCount: number;
  alive: boolean;
  nextReqId: number;
  /** Which of all scripts was the last one in it. */
  lastScript: number;
  /** It has variables of the scripts that the other program of the chat has not taken over since. */
  hasNewest: boolean;
  /**
   * The program it has the variables from, which keeps what they were then, and how many scripts have run in this one since.
   * Without a number, it had some of its own as well.
   */
  took: { readonly from: LocalKernelSession; scripts: number | undefined } | undefined;
  /** The program that had taken its variables over is gone, and it does not know that yet. */
  mustTakeBack: boolean;
  knowsPassing: boolean;
  /** Variables that go to the other program or come from it. */
  asked?: { readonly id: number; readonly answer: (given: unknown) => void } | undefined;
  /** The memory it took up after its last script. */
  heldBytes: number;
  activeEval?: PendingEvalWaiter | undefined;
  readonly readyPromise: Promise<void>;
  resolveReady: () => void;
  rejectReady: (err: Error) => void;
  /** What was printed since the last script ended. */
  printed: LongAnswer;
  /** Written behind what a script printed. */
  readonly printedMark: Buffer;
  /** While a script runs, until the mark behind it. */
  allPrinted?: Promise<void> | undefined;
  /** Called at the mark. */
  onAllPrinted?: (() => void) | undefined;
  isStoring: boolean;
  /** Once nothing can be printed any more. */
  printingEnded: Promise<void>;
  /** Set once the kernel is being stopped, until it has. */
  stopping?: Promise<void> | undefined;
}

type KernelSession = LocalKernelSession;

/** What is said when a program is ended. */
interface HowEnded {
  /** For the next script. */
  readonly why?: WhyGone | undefined;
  /** For the script that runs in it. */
  readonly error?: string | undefined;
}

interface ChatWithPrograms {
  /** The scripts of a chat run one after the other, whichever program they run in: each finds what the ones before it have left. */
  tail: Promise<void>;
  /** The scripts that run or wait. */
  scripts: number;
  /** How often a program has ended with variables in it. */
  losses: number;
  /** For the next script. */
  notes: string[];
}

const PROGRAMS: readonly PythonProgram[] = ['online', 'offline'];
const keyOf = (sessionId: string, program: PythonProgram): string => `${program}:${sessionId}`;

type Started = { readonly session: KernelSession } | { readonly error: string };

/** What a program needs to know about a script to pass on its variables. */
interface ScriptToPassTo {
  readonly code: string;
  /** Variables that the script gets from its caller. */
  readonly bound: readonly string[];
}

interface HowToPass {
  /** The script can run where the variables are, when it can't have them elsewhere. */
  readonly mayStay: boolean;
  readonly mayGo: boolean;
  /** The program goes by its own variables all the same, as nothing can come back to it. */
  readonly keeps: boolean;
  /** The last script has run there: its folder, environment and the like go along. */
  readonly moves: boolean;
}

type PlaceForScript = { readonly session: KernelSession; readonly notes: readonly string[] } | { readonly error: string };

type Passed =
  /** Where the script runs, and what it needs but does not have there. Undefined: all of it. */
  | { readonly session: KernelSession; readonly needed: readonly string[] | undefined }
  /** It runs where the variables are, because of these. None: a thread is still working on them. */
  | { readonly stays: readonly string[] | undefined }
  | { readonly error: string };

/** What the functions of `PYTHON_PASSING` answer. */
const passingAnswer = z.object({
  missing: z.array(z.string()),
  has: z.record(z.number()),
  file: z.boolean(),
  names: z.array(z.string()),
  needed: z.array(z.string()),
  left: z.boolean(),
  stays: z.array(z.string()),
  failed: z.array(z.string()),
  error: z.string(),
}).partial();

// ---------------------------------------------------------------------------
// Manager Implementation
// ---------------------------------------------------------------------------

/**
 * The Python programs that run the scripts of the chats. One stays as long as its chat, so that a script finds the variables
 * of the ones before it, unless the memory of the computer runs out. When they are gone, the next script is told.
 *
 * A chat has a second one when some of its scripts may use the network and some may not. The variables go from one to the
 * other with the scripts, see `PYTHON_PASSING`. A script that needs something that can't go runs where it is, if that is the
 * program without the network.
 */
export class PythonPtcKernelManager {
  /** The one that was used last is at the end. */
  private readonly sessions = new Map<string, KernelSession>();
  private readonly chats = new Map<string, ChatWithPrograms>();
  private readonly variables: PythonVariables;
  private readonly freeMemory: () => number;
  private readonly memoryBelow: (pid: number) => Promise<number>;
  private looking: ReturnType<typeof setInterval> | undefined;
  private scripts = 0;
  private readonly defaultEvalTimeoutMs: number;
  private readonly pythonBin: string;
  private readonly spawnProcess: PythonPtcSpawnProcessFn;
  private readonly folderOf: (sessionId: string) => string | undefined;
  private readonly clock: () => number;

  constructor(private readonly options: PythonPtcKernelManagerOptions) {
    this.variables = new PythonVariables(options.memory ?? new ChatMemoryHere());
    this.freeMemory = options.freeMemory ?? freeMemory;
    this.memoryBelow = options.memoryBelow ?? memoryBelow;
    this.defaultEvalTimeoutMs = Math.max(100, Math.floor(options.defaultEvalTimeoutMs ?? DEFAULT_PTC_EVAL_TIMEOUT_MS));
    this.pythonBin = options.pythonBin?.trim() || 'python3';
    this.spawnProcess = options.spawnProcess ?? spawnContainedProcess;
    this.folderOf = options.folderOf ?? ((sessionId) => sessionFolder(sessionId));
    this.clock = options.clock ?? (() => Date.now());
  }

  /** The programs of a chat that run. */
  private programsOf(sessionId: string): KernelSession[] {
    return PROGRAMS.flatMap((program) => this.sessions.get(keyOf(sessionId, program)) ?? []);
  }

  hasSession(sessionId: string): boolean {
    return this.programsOf(sessionId).length > 0;
  }

  listSessions(): readonly PythonPtcSessionInfo[] {
    return [...this.sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      workspaceRoot: s.workspaceRoot,
      backend: s.kind,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
      evalCount: s.evalCount,
      toolCallCount: s.toolCallCount,
      alive: s.alive,
    }));
  }

  /** Ends the Python programs of a chat, so that its next script begins without variables. */
  async teardownSession(sessionId: string, how: HowEnded = {}): Promise<boolean> {
    const programs = this.programsOf(sessionId);
    await Promise.all(programs.map((session) => this.endProgram(session, how)));
    return programs.length > 0;
  }

  /** Forgets a program that has ended or is about to. False when that was done before. */
  private leave(session: KernelSession): boolean {
    session.alive = false;
    if (this.sessions.get(session.key) !== session) return false;
    this.sessions.delete(session.key);
    if (this.sessions.size === 0) {
      clearInterval(this.looking);
      this.looking = undefined;
    }
    return true;
  }

  private chatOf(sessionId: string): ChatWithPrograms {
    const known = this.chats.get(sessionId);
    if (known) return known;
    const chat: ChatWithPrograms = { tail: Promise.resolve(), scripts: 0, losses: 0, notes: [] };
    this.chats.set(sessionId, chat);
    return chat;
  }

  private forgetIfUnused(sessionId: string): void {
    if (this.chats.get(sessionId)?.scripts === 0 && this.programsOf(sessionId).length === 0) this.chats.delete(sessionId);
  }

  /**
   * Notes what is gone with a program, for the next script. With 'said' it gives a sentence instead, for the script that ran in
   * the program.
   */
  private lose(session: KernelSession, how: WhyGone | 'said' | undefined): string {
    if (!session.hasNewest) return '';
    session.hasNewest = false;
    const { sessionId, took } = session;
    const chat = this.chatOf(sessionId);
    // With other folders or rights, a script that waits gets a new program.
    if (how !== 'folders' && how !== 'rights') chat.losses += 1;
    if (took?.from.alive) {
      took.from.hasNewest = true;
      took.from.mustTakeBack = true;
    }
    const isAllGone = !this.programsOf(sessionId).some((other) => other !== session && other.hasNewest);
    if (isAllGone) chat.notes = [];
    if (how === undefined) return '';
    if (isAllGone) {
      if (how === 'said') this.variables.goneAsSaid(sessionId);
      else this.variables.gone(sessionId, how);
      return 'The variables of this Python session are gone.';
    }
    const scripts = took?.from.alive ? took.scripts : undefined;
    if (scripts === 0) return '';
    if (how !== 'said') chat.notes.push(partlyGone(how, scripts));
    return partlyGoneNow(scripts);
  }

  private async endProgram(session: KernelSession, { why, error }: HowEnded = {}): Promise<void> {
    if (!this.leave(session)) return session.stopping;
    this.lose(session, why);
    session.asked?.answer(undefined);
    this.forgetIfUnused(session.sessionId);

    if (session.activeEval) {
      const active = session.activeEval;
      session.activeEval = undefined;
      active.cleanup();
      active.reject(new Error(error ?? `Python PTC kernel for session "${session.sessionId}" was torn down.`));
    }

    const { allPrinted } = session;
    session.stopping = stopChildGracefully(session.handle, {
      // Between two scripts the kernel ends by itself then. In the middle of one it passes on what that has printed.
      cancel: async () => {
        session.handle.stdin?.end?.();
        await Promise.race([session.handle.exited, ...(allPrinted ? [allPrinted] : [])]);
      },
      graceMs: allPrinted ? PASSES_ON_WITHIN_MS : 150,
      // A script that was stopped can have made copies of itself that take no signal.
      withGroup: true,
      forcedExitMs: 1_500,
    });
    await session.stopping;
  }

  async teardownAll(): Promise<void> {
    await Promise.all([...this.sessions.values()].map((session) => this.endProgram(session)));
  }

  private async noteMemory(session: KernelSession): Promise<void> {
    session.heldBytes = await this.memoryBelow(session.handle.pid).catch(() => session.heldBytes);
    this.makeRoom();
  }

  /**
   * The programs that wait for a next script take up no more memory between them than there is still free. One whose variables
   * the other program of its chat has as well ends first, then the one that has waited longest. The one that was used last stays.
   */
  private makeRoom(): void {
    const waiting = [...this.sessions.values()].filter(({ sessionId }) => this.chatOf(sessionId).scripts === 0);
    let held = waiting.reduce((sum, { heldBytes }) => sum + heldBytes, 0);
    let free = waiting.length > 1 ? this.freeMemory() : Infinity;
    for (const session of waiting.slice(0, -1).sort((a, b) => Number(a.hasNewest) - Number(b.hasNewest))) {
      if (held <= free) return;
      held -= session.heldBytes;
      free += session.heldBytes;
      void this.endProgram(session, { why: 'memory' });
    }
  }

  async eval(input: PythonPtcEvalInput, ctx: ToolExecutionContext): Promise<PythonPtcEvalResult> {
    if (ctx.signal.aborted) return notRun(ABORTED, true);

    const chat = this.chatOf(ctx.sessionId);
    const { tail, losses } = chat;
    const turn = Promise.withResolvers<void>();
    chat.tail = turn.promise;
    chat.scripts += 1;

    let found: Promise<PlaceForScript> | undefined;
    const stopped = Promise.withResolvers<undefined>();
    const onAbort = (): void => stopped.resolve(undefined);
    try {
      await tail;
      if (ctx.signal.aborted) return notRun(ABORTED, true);
      if (chat.losses !== losses) return notRun('This script was not run: the Python program it waited for has ended, and the variables in it are gone.');
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      found = this.placeFor(input, ctx);
      const place = await Promise.race([found, stopped.promise]);
      if (!place) return notRun(ABORTED, true);
      if ('error' in place) return notRun(place.error, ctx.signal.aborted);
      const { session, notes } = place;
      const result = await this.evalInLocalKernel(session, input, ctx, notes);
      if (session.alive) this.touchSession(session);
      return result;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      const end = (): void => {
        chat.scripts -= 1;
        if (chat.scripts === 0) for (const session of this.programsOf(ctx.sessionId)) void this.noteMemory(session);
        this.forgetIfUnused(ctx.sessionId);
        turn.resolve();
      };
      // Variables that are on their way to another program get there, also when their script was stopped meanwhile.
      if (found) void found.then(end, end);
      else end();
    }
  }

  /** The program that the script runs in, with the variables of the scripts before it. */
  private async placeFor(input: PythonPtcEvalInput, ctx: ToolExecutionContext): Promise<PlaceForScript> {
    const { containment: { blockedError }, desiredPosture: wanted } = resolveDesiredPythonPtcPosture(this.withLiveContainment(ctx), input);
    if (blockedError) {
      // When it is not only this script that asks for what isn't there, the programs of the chat don't stay either.
      if (resolveToolContainment(this.withLiveContainment(ctx)).blockedError) await this.teardownSession(ctx.sessionId, { why: 'rights', error: blockedError });
      return { error: blockedError };
    }
    const [own, other]: [PythonProgram, PythonProgram] = wanted.isolateNetwork ? ['offline', 'online'] : ['online', 'offline'];
    for (const session of this.programsOf(ctx.sessionId)) {
      // The one for the other scripts differs in the network, and in the sandbox when only scripts without the network need it.
      const why = whyNewProgram(session.posture, session.program === own ? wanted : { ...wanted, useSandbox: session.posture.useSandbox });
      if (why) await this.endProgram(session, { why });
    }
    let here = this.sessions.get(keyOf(ctx.sessionId, own));
    for (const session of this.programsOf(ctx.sessionId)) {
      if (!session.mustTakeBack) continue;
      session.mustTakeBack = false;
      await this.ask(session, 'back', { names: null });
    }
    const start = async (): Promise<Started> => {
      if (here) return { session: here };
      const started = await this.startProgram(ctx, input);
      if ('session' in started) here = started.session;
      return started;
    };

    const there = this.sessions.get(keyOf(ctx.sessionId, other));
    if (!there?.hasNewest) {
      const started = await start();
      return 'error' in started ? started : { ...started, notes: [] };
    }
    const script: ScriptToPassTo = { code: input.code, bound: Object.keys(input.bindings ?? {}) };
    const passed = await this.passOn(there, here, start, script, {
      moves: there.lastScript > (here?.lastScript ?? 0),
      mayStay: own === 'online' && whyNewProgram(there.posture, wanted) === undefined,
      // Nothing that was made in the sandbox comes out of it.
      mayGo: wanted.useSandbox || !there.posture.useSandbox,
      keeps: wanted.useSandbox && !there.posture.useSandbox,
    });
    if ('error' in passed) return passed;
    if ('session' in passed) return { session: passed.session, notes: notPassedOn(passed.needed, other) };

    const notes = [ranWithoutNetwork(passed.stays)];
    if (here?.hasNewest) {
      const added = await this.passOn(here, there, async () => ({ session: there }), script, { moves: here.lastScript > there.lastScript, mayStay: false, mayGo: true, keeps: false });
      if ('error' in added) return added;
      if ('session' in added) notes.push(...notPassedOn(added.needed, own));
    }
    return { session: there, notes };
  }

  /**
   * Passes the variables of one program on to the other when the script needs them. `start` gives the other one, which `to` is
   * if it runs already.
   */
  private async passOn(from: KernelSession, to: KernelSession | undefined, start: () => Promise<Started>, script: ScriptToPassTo, { moves, mayStay, mayGo, keeps }: HowToPass): Promise<Passed> {
    const seen = to?.hasNewest ? await this.ask(to, 'look', { ...script }) : undefined;
    const folder = this.folderOf(from.sessionId);
    const file = `gv-variables-${randomUUID()}`;
    const path = join(folder === undefined ? '/tmp' : temporaryPath(folder), file);
    const pathIn = ({ handle }: KernelSession): string => (handle.sandboxedWithBwrap ? join('/tmp', file) : path);
    // For a while, there are two of everything.
    const hasRoom = from.heldBytes <= this.freeMemory();
    const without: string[] = [];
    try {
      for (;;) {
        const given = await this.ask(from, 'give', {
          ...script, also: seen?.missing ?? [], has: seen?.has ?? {}, without, may_stay: mayStay, may_go: mayGo && hasRoom, keeps, moves, path: pathIn(from),
        });
        const hasFailed = given?.error !== undefined;
        if (mayStay && (hasFailed || given?.stays)) return { stays: given.stays };
        const names = given?.names ?? [];
        const needed = hasFailed ? undefined : given?.needed ?? [];
        const started = await start();
        if ('error' in started) {
          if (names.length > 0) await this.ask(from, 'back', { names });
          return started;
        }
        const { session } = started;
        if (!given?.file) return { session, needed };

        const taken = await this.ask(session, 'take', { path: pathIn(session), names: given.names ?? null, needed });
        if (taken && names.length === 0) return { session, needed };
        if (taken && taken.error === undefined && !taken.failed?.length) {
          session.took = { from, scripts: session.hasNewest ? undefined : 0 };
          session.hasNewest = true;
          from.took = undefined;
          from.hasNewest = given.left === true;
          return { session, needed };
        }
        if (names.length > 0) await this.ask(from, 'back', { names });
        if (!taken) {
          const hasBegun = await session.readyPromise.then(() => true, () => false);
          // Why it could not begin is said when the script is to run in it.
          return hasBegun ? { error: 'This script was not run: its Python program ended while it took over the variables of the scripts before it. They are still there.' } : { session, needed };
        }
        without.push(...(taken.failed ?? names));
      }
    } finally {
      // One that has taken it has deleted it.
      void rm(path, { force: true }).catch(() => {});
    }
  }

  /** Calls a function of `PYTHON_PASSING` in the program. Undefined when that has ended meanwhile. */
  private async ask(session: KernelSession, does: 'look' | 'give' | 'take' | 'back', about: Readonly<Record<string, unknown>>): Promise<z.infer<typeof passingAnswer> | undefined> {
    if (!session.alive) return undefined;
    const id = session.nextReqId;
    session.nextReqId += 1;
    const answer = Promise.withResolvers<unknown>();
    session.asked = { id, answer: answer.resolve };
    const callOff = afterAwake(VARIABLES_GO_WITHIN_MS, () => void this.endProgram(session, { why: 'ended' }));
    this.writeLocalFrame(session, { jsonrpc: '2.0', id, method: 'variables', params: { do: does, about, ...(session.knowsPassing ? {} : { source: PYTHON_PASSING }) } });
    session.knowsPassing = true;
    const given = await answer.promise;
    callOff();
    session.asked = undefined;
    if (given === undefined) return undefined;
    const parsed = passingAnswer.safeParse(given);
    return parsed.success ? parsed.data : { error: 'The answer of the Python program could not be read.' };
  }

  private touchSession(session: KernelSession): void {
    session.lastUsedAt = this.clock();
    this.sessions.delete(session.key);
    this.sessions.set(session.key, session);
  }

  private isOsContainmentRequired(): boolean {
    const req = this.options.requireOsContainment;
    return typeof req === 'function' ? req() : req === true;
  }

  private withLiveContainment(ctx: ToolExecutionContext): ToolExecutionContext {
    return this.isOsContainmentRequired() && !ctx.requireOsContainment
      ? { ...ctx, requireOsContainment: true }
      : ctx;
  }

  private async startProgram(ctx: ToolExecutionContext, input: PythonPtcEvalInput): Promise<Started> {
    let resolved = resolveDesiredPythonPtcPosture(this.withLiveContainment(ctx), input);
    if (resolved.containment.useSandbox) {
      await askGitBeforehand({ cwd: resolved.safeWorkspace, ...resolved.binds, sessionFolder: this.folderOf(ctx.sessionId) }, ctx.signal);
      if (ctx.signal.aborted) return { error: ABORTED };
      resolved = resolveDesiredPythonPtcPosture(this.withLiveContainment(ctx), input);
    }
    const { safeWorkspace, containment, binds, desiredPosture } = resolved;
    if (containment.blockedError) return { error: containment.blockedError };
    const program: PythonProgram = desiredPosture.isolateNetwork ? 'offline' : 'online';
    const evalFramePrefix = `${PTC_FRAME_PREFIX}E:${randomBytes(16).toString('hex')}:`;
    const toolFramePrefix = `${PTC_FRAME_PREFIX}T:${randomBytes(16).toString('hex')}:`;

    let handle: ContainedProcessHandle;
    try {
      handle = this.spawnProcess([this.pythonBin, '-I', '-u', '-c', PYTHON_PTC_KERNEL_BOOTSTRAP], {
        cwd: safeWorkspace,
        ...(binds.extraRwBinds.length > 0 ? { extraRwBinds: binds.extraRwBinds } : {}),
        ...(binds.extraRoBinds.length > 0 ? { extraRoBinds: binds.extraRoBinds } : {}),
        ...(binds.readOnlyCwd ? { readOnlyCwd: true } : {}),
        ...(containment.useSandbox ? { sessionFolder: this.folderOf(ctx.sessionId) } : {}),
        sandboxPolicy: containment.useSandbox ? 'contain' : 'host',
        boundary: containment.requireBoundary ? 'required' : 'host-allowed',
        isolateNetwork: containment.isolateNetwork,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }

    // Unlike what people print, it begins with a sign that no text has.
    const printedMark = `\x1e${randomBytes(16).toString('hex')}\n`;

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // It can end while no script waits for it.
    readyPromise.catch(() => {});

    const now = this.clock();
    const session: LocalKernelSession = {
      kind: 'local-contained',
      key: keyOf(ctx.sessionId, program),
      program,
      sessionId: ctx.sessionId,
      workspaceRoot: safeWorkspace,
      posture: desiredPosture,
      evalFramePrefix,
      toolFramePrefix,
      handle,
      createdAt: now,
      lastUsedAt: now,
      evalCount: 0,
      toolCallCount: 0,
      alive: true,
      nextReqId: 1,
      lastScript: 0,
      hasNewest: false,
      took: undefined,
      mustTakeBack: false,
      knowsPassing: false,
      heldBytes: 0,
      readyPromise,
      resolveReady,
      rejectReady,
      printed: this.newOutput(ctx.sessionId),
      printedMark: Buffer.from(printedMark),
      isStoring: false,
      printingEnded: Promise.resolve(),
    };

    this.sessions.set(session.key, session);
    if (this.looking === undefined) {
      this.looking = setInterval(() => this.makeRoom(), LOOKS_AT_MEMORY_MS);
      unrefTimer(this.looking);
    }
    this.attachLocalStreams(session);
    this.makeRoom();
    try {
      const written = handle.stdin?.write(`${JSON.stringify({ evalPrefix: evalFramePrefix, toolPrefix: toolFramePrefix, printedMark })}\n`);
      void Promise.resolve(written).catch(rejectReady);
    } catch (err) {
      rejectReady(err instanceof Error ? err : new Error(String(err)));
    }
    return { session };
  }

  private attachLocalStreams(session: LocalKernelSession): void {
    const { stdout, stderr } = session.handle;
    if (stderr) session.printingEnded = this.readPrinted(session, stderr);

    if (stdout) {
      const decoder = new TextDecoder();
      const message = new IncomingMessage();
      void readPieces(stdout, (piece) => {
        const text = decoder.decode(piece, { stream: true });
        let from = 0;
        for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n', from)) {
          message.add(text.slice(from, end));
          from = end + 1;
          this.takeLine(session, message.take());
        }
        message.add(text.slice(from));
      });
    }

    void session.handle.exited.catch(() => undefined).then((code) => {
      const lost = this.leave(session) ? this.lose(session, session.activeEval ? 'said' : 'ended') : '';
      this.forgetIfUnused(session.sessionId);
      session.asked?.answer(undefined);
      const how = `Python PTC kernel exited unexpectedly${code === undefined ? '' : ` with code ${code}`}`;
      session.rejectReady(new Error(`${how}.`));
      if (session.activeEval) {
        const active = session.activeEval;
        session.activeEval = undefined;
        active.cleanup();
        active.reject(new Error(`${how}. ${lost}`));
      }
    });
  }

  private newOutput(sessionId: string): LongAnswer {
    return new LongAnswer(MAX_EXEC_OUTPUT_BYTES, this.folderOf(sessionId));
  }

  /** Stores what is printed, for each script by itself. */
  private async readPrinted(session: LocalKernelSession, stream: ReadableStream<Uint8Array>): Promise<void> {
    const { printedMark: mark } = session;
    // What may be the beginning of the mark, until the next piece shows it
    let held = Buffer.alloc(0);
    const store = async (piece: Uint8Array): Promise<void> => {
      session.isStoring = true;
      await session.printed.add(piece);
      session.isStoring = false;
    };
    await readPieces(stream, async (piece) => {
      let rest = Buffer.concat([held, piece]);
      for (let at = rest.indexOf(mark); at >= 0; at = rest.indexOf(mark)) {
        await store(rest.subarray(0, at));
        session.printed = this.newOutput(session.sessionId);
        session.allPrinted = undefined;
        session.onAllPrinted?.();
        rest = rest.subarray(at + mark.length);
      }
      let until = Math.max(0, rest.length - mark.length + 1);
      while (!mark.subarray(0, rest.length - until).equals(rest.subarray(until))) until += 1;
      held = Buffer.from(rest.subarray(until));
      await store(rest.subarray(0, until));
    });
    await store(held);
    await session.printed.finish();
  }

  private takeLine(session: LocalKernelSession, line: string | TooLargeMessage): void {
    if (typeof line === 'string') {
      if (line.startsWith(session.evalFramePrefix)) {
        this.handleLocalFrame(session, 'eval', line.slice(session.evalFramePrefix.length));
      } else if (line.startsWith(session.toolFramePrefix)) {
        this.handleLocalFrame(session, 'tool', line.slice(session.toolFramePrefix.length));
      }
      return;
    }
    if (line.method !== 'tool.call' || line.asks === undefined) return;
    this.writeLocalFrame(session, {
      jsonrpc: '2.0',
      id: line.asks,
      error: { code: -32004, message: `The arguments of this tool call have ${line.chars.toLocaleString('en-US')} characters, for which this computer has too little free memory.` },
    });
  }

  private handleLocalFrame(
    session: LocalKernelSession,
    channel: 'eval' | 'tool',
    rawJson: string,
  ): void {
    let parsed: unknown;
    try {
      parsed = parseJsonExactly(rawJson);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as Record<string, unknown>;

    if (channel === 'eval' && msg['method'] === 'ready') {
      session.resolveReady();
      return;
    }

    // What the script has written so far has to be there for the tool it calls now, or for the next one after its answer.
    carryOverNewFiles();
    if (channel === 'tool' && msg['method'] === 'tool.call') {
      const callId = msg['id'];
      const params = msg['params'];
      if ((typeof callId !== 'number' && typeof callId !== 'string') || !params || typeof params !== 'object' || Array.isArray(params)) {
        return;
      }
      const active = session.activeEval;
      if (!active) {
        this.writeLocalFrame(session, {
          jsonrpc: '2.0',
          id: callId,
          error: { code: -32000, message: 'No active evaluation context for tool.call' },
        });
        return;
      }
      const preContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
      if (
        preContainment.blockedError
        || (preContainment.isolateNetwork && !session.posture.isolateNetwork)
        || (preContainment.requireBoundary && !session.posture.requireBoundary)
      ) {
        void this.endProgram(session, {
          why: 'rights',
          error: preContainment.blockedError
            ?? 'Session security posture tightened while Python PTC kernel lacked required containment/network isolation; kernel torn down fail-closed.',
        });
        return;
      }
      const name = typeof (params as Record<string, unknown>)['name'] === 'string'
        ? ((params as Record<string, unknown>)['name'] as string)
        : '';
      const rawArgs = (params as Record<string, unknown>)['args'];
      const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
      active.hostToolCalls += 1;
      const ranMs = (params as Record<string, unknown>)['ranMs'];
      active.limit.callStarted(typeof ranMs === 'number' ? ranMs : 0);
      session.toolCallCount += 1;
      const passFiles = active.filesOfNextCall?.() ?? active.ctx.passFiles;
      void active.calls.run((call) => this.handleToolCallback(name, args, { ...active.ctx, passFiles }, call)).then(
        (res) => {
          active.limit.callEnded();
          if (!session.alive) return;
          const postContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
          if (
            postContainment.blockedError
            || (postContainment.isolateNetwork && !session.posture.isolateNetwork)
            || (postContainment.requireBoundary && !session.posture.requireBoundary)
          ) {
            void this.endProgram(session, {
              why: 'rights',
              error: postContainment.blockedError
                ?? 'Session security posture tightened during tool call while Python PTC kernel lacked required containment/network isolation; kernel torn down fail-closed.',
            });
            return;
          }
          if (res.ok) {
            this.writeLocalFrame(session, { jsonrpc: '2.0', id: callId, result: res.output });
          } else {
            this.writeLocalFrame(session, {
              jsonrpc: '2.0',
              id: callId,
              error: { code: -32001, message: res.error },
            });
          }
        },
        (err: unknown) => {
          active.limit.callEnded();
          if (!session.alive) return;
          const postContainment = resolveToolContainment(this.withLiveContainment(active.ctx));
          if (
            postContainment.blockedError
            || (postContainment.isolateNetwork && !session.posture.isolateNetwork)
            || (postContainment.requireBoundary && !session.posture.requireBoundary)
          ) {
            void this.endProgram(session, {
              why: 'rights',
              error: postContainment.blockedError
                ?? 'Session security posture tightened during tool call while Python PTC kernel lacked required containment/network isolation; kernel torn down fail-closed.',
            });
            return;
          }
          this.writeLocalFrame(session, {
            jsonrpc: '2.0',
            id: callId,
            error: { code: -32002, message: err instanceof Error ? err.message : String(err) },
          });
        },
      );
      return;
    }

    if (channel !== 'eval') return;
    if (session.asked && msg['id'] === session.asked.id) {
      session.asked.answer(msg['result']);
      return;
    }

    // Response to `eval` request (authenticated by evalFramePrefix)
    const active = session.activeEval;
    if (active && msg['id'] === active.id) {
      session.activeEval = undefined;
      active.cleanup();
      const rawRes = msg['result'];
      const toolCalls = active.hostToolCalls;
      if (!rawRes || typeof rawRes !== 'object' || Array.isArray(rawRes)) {
        active.resolve({ ok: false, error: 'Malformed eval response from Python PTC kernel.', toolCalls });
        return;
      }
      const rec = rawRes as Record<string, unknown>;
      session.evalCount += 1;
      active.resolve({
        ok: rec['ok'] === true,
        ...(rec['result'] !== undefined ? { result: rec['result'] } : {}),
        ...(typeof rec['error'] === 'string' ? { error: rec['error'] } : {}),
        toolCalls,
      });
    }
  }

  private writeLocalFrame(session: LocalKernelSession, frame: Record<string, unknown>): void {
    // The process may have exited, which a long message only notices later.
    try {
      void Promise.resolve(session.handle.stdin?.write(`${PTC_FRAME_PREFIX}${JSON.stringify(frame)}\n`)).catch(() => {});
    } catch {
      // Said by its exit
    }
  }

  private async evalInLocalKernel(
    session: LocalKernelSession,
    input: PythonPtcEvalInput,
    ctx: ToolExecutionContext,
    more: readonly string[],
  ): Promise<PythonPtcEvalResult> {
    const { printed } = session;

    // The time of the script begins once the kernel is there, which takes longer on a busy computer. One that can't start ends with the reason.
    const stopWaiting = (): void => session.rejectReady(new Error(ABORTED));
    ctx.signal.addEventListener('abort', stopWaiting, { once: true });
    try {
      if (ctx.signal.aborted) stopWaiting();
      await session.readyPromise;
    } catch (err) {
      await this.endProgram(session);
      await this.printedByStopped(session);
      return {
        ...notRun(err instanceof Error ? err.message : String(err), ctx.signal.aborted),
        output: await printed.finish(),
      };
    } finally {
      ctx.signal.removeEventListener('abort', stopWaiting);
    }

    const allPrinted = new Promise<void>((resolve) => {
      session.onAllPrinted = resolve;
    });
    session.allPrinted = allPrinted;
    const notes = [...this.scriptBegins(session), ...more];
    const end = await this.runScript(session, input, ctx);
    if (session.alive) await Promise.race([allPrinted, session.handle.exited]);
    if (!session.alive) await this.printedByStopped(session);
    if (end.result !== undefined) {
      void printed.addBelow(typeof end.result === 'string' ? end.result : JSON.stringify(end.result, null, 2));
    }
    return { ...end, output: [...notes, await printed.finish()].join('\n'), backend: 'local-contained' };
  }

  /** What is said to a script that does not find the variables of the ones before it. */
  private scriptBegins(session: LocalKernelSession): string[] {
    const { sessionId, took } = session;
    const programs = this.programsOf(sessionId);
    const notes = [
      ...this.variables.scriptBegins(sessionId, programs.some(({ hasNewest }) => hasNewest)),
      ...this.chatOf(sessionId).notes.splice(0),
    ];
    this.scripts += 1;
    session.lastScript = this.scripts;
    session.hasNewest = true;
    if (took?.scripts !== undefined) session.took = { from: took.from, scripts: took.scripts + 1 };
    for (const other of programs) if (other.took?.from === session) other.took = { from: session, scripts: undefined };
    return notes;
  }

  /** Waits until all is stored that was printed before the kernel ended. */
  private async printedByStopped(session: LocalKernelSession): Promise<void> {
    await session.stopping;
    let hasEnded = false;
    const ended = session.printingEnded.then(() => {
      hasEnded = true;
    });
    // A program that a script left running keeps its output open.
    do await Promise.race([ended, Bun.sleep(LEFT_RUNNING_MS)]); while (!hasEnded && session.isStoring);
  }

  private runScript(session: LocalKernelSession, input: PythonPtcEvalInput, ctx: ToolExecutionContext): Promise<ScriptEnd> {
    const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? this.defaultEvalTimeoutMs));
    const reqId = session.nextReqId;
    session.nextReqId += 1;

    return new Promise<ScriptEnd>((resolve) => {
      let settled = false;
      let limit: ScriptClock | undefined;
      // Ends the tool calls of a script that was stopped: a card still waiting for an answer goes away with it.
      const stopped = new AbortController();

      const cleanup = (): void => {
        limit?.stop();
        ctx.signal.removeEventListener('abort', onAbort);
      };

      const finish = (res: ScriptEnd): void => {
        if (settled) return;
        settled = true;
        cleanup();
        if (session.activeEval?.id === reqId) {
          session.activeEval = undefined;
        }
        if (!session.alive) stopped.abort(new Error(res.error ?? 'The Python script was stopped.'));
        resolve(res);
      };

      /** Ends the script before its kernel, so that the reason given here is the one that counts. */
      const stop = (error: string, why: { readonly timedOut: true } | { readonly aborted: true }): void => {
        stopped.abort(new Error(error));
        const toolCalls = session.activeEval?.id === reqId ? session.activeEval.hostToolCalls : 0;
        finish({ ok: false, error, toolCalls, ...why });
        void this.endProgram(session, 'timedOut' in why ? {} : { why: 'stopped' });
      };

      const onAbort = (): void => stop(ABORTED, { aborted: true });

      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      limit = new ScriptClock(timeoutMs, () => {
        stop(`Python PTC evaluation timed out after ${timeoutMs}ms and was stopped. ${this.lose(session, 'said')}`, { timedOut: true });
      });

      const signal = AbortSignal.any([ctx.signal, stopped.signal]);
      session.activeEval = {
        id: reqId,
        ctx: { ...ctx, signal },
        calls: new ScriptCalls(ctx.workspaceRoot, signal),
        filesOfNextCall: input.filesOfNextCall,
        hostToolCalls: 0,
        limit,
        resolve: (res) => finish(res),
        reject: (err) => finish({ ok: false, error: err.message, toolCalls: session.activeEval?.hostToolCalls ?? 0 }),
        cleanup,
      };

      this.writeLocalFrame(session, {
        jsonrpc: '2.0',
        id: reqId,
        method: 'eval',
        params: {
          code: input.code,
          ...(input.bindings !== undefined ? { bindings: input.bindings } : {}),
          number: session.lastScript,
        },
      });
    });
  }

  /**
   * Route every Python -> host tool call through `PolicyGate` + `ExposureTracker` +
   * `UntrustedContentLedger`.
   */
  private async handleToolCallback(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolExecutionContext,
    call: ScriptCall,
  ): Promise<{ readonly ok: true; readonly output: string } | { readonly ok: false; readonly error: string }> {
    const { registry } = this.options;
    // By its own name or the one the model has for it.
    const own = registry.get(name, ctx.sessionId) ? name : ownToolName(name, registry.list(ctx.sessionId).map((one) => one.name));
    if (!name || FORBIDDEN_RECURSIVE_TOOLS.has(own)) {
      return { ok: false, error: `Refused recursive or invalid tool call "${name}" from Python PTC kernel.` };
    }
    const tool = registry.get(own, ctx.sessionId);
    if (!tool) {
      return { ok: false, error: `Unknown tool "${name}".` };
    }
    const parsed = parseToolInput(tool.inputSchema, args);
    if (!parsed.success) {
      return {
        ok: false,
        error: `Invalid arguments for "${name}": ${parsed.problem}`,
      };
    }

    const wsRoots = resolveWorkspaceRoots(ctx);
    const activity = await call.begin(tool, () => tool.describeActivity(parsed.data, {
      sessionId: ctx.sessionId,
      workspaceRoot: ctx.workspaceRoot,
      additionalWorkspaceRoots: wsRoots.additionalRoots,
      readOnlyWorkspaceRoots: ctx.readOnlyWorkspaceRoots,
      isReadOnlySession: ctx.isReadOnlySession,
      judgmentPort: ctx.judgmentPort,
    }));
    const preCtx = this.withLiveContainment(ctx);
    const containment = resolveToolContainment(preCtx);
    const mode: PermissionMode =
      typeof this.options.permissionMode === 'function'
        ? this.options.permissionMode(ctx.sessionId)
        : (this.options.permissionMode ?? 'ask');

    const policyRequest: PolicyRequest = {
      sessionId: ctx.sessionId,
      workspaceRoot: ctx.workspaceRoot,
      ...(wsRoots.additionalRoots.length > 0 ? { additionalWorkspaceRoots: wsRoots.additionalRoots } : {}),
      toolName: tool.name,
      riskClass: tool.riskClass,
      summary: activity.label,
      ...(activity.command !== undefined ? { command: activity.command } : {}),
      ...(activity.targetPaths !== undefined ? { targetPaths: activity.targetPaths } : {}),
      temporaryFolders: activity.temporaryFolders,
      lookAhead: activity.lookAhead,
      rawInput: args,
      ownsItsInput: tool.ownsItsInput,
      sandboxed: containment.hasOsContainment && containment.useSandbox,
      mode,
      signal: ctx.signal,
    };

    let policyIsolateNetwork: boolean | undefined;
    let confirmedByUser: true | undefined;
    let effectiveInput: unknown = parsed.data;
    const evaluator: PythonPtcPolicyEvaluator | undefined =
      this.options.policyCheck
      ?? (this.options.policyGate ? (req) => this.options.policyGate!.evaluate(req) : undefined);

    if (evaluator) {
      const decision = await call.judged(async (cardTurn) => evaluator(policyRequest, cardTurn));
      if (decision.action === 'deny') {
        return {
          ok: false,
          error: decision.deniedByUser ? `The user denied "${name}"${decision.deniedWhy ? `, and says: ${decision.deniedWhy}` : '.'}`
            : decision.cannotWork ? decision.reason : `Policy denied tool "${name}": ${decision.reason}`,
        };
      }
      ({ confirmedByUser } = decision);
      let askRequest: PolicyRequest = policyRequest;
      if (decision.updatedInput !== undefined) {
        const applied = applyPythonPtcUpdatedInput(tool, policyRequest, decision.updatedInput, ctx);
        if (!applied.ok) {
          return { ok: false, error: applied.error };
        }
        effectiveInput = applied.effectiveInput;
        askRequest = applied.askRequest;
      }
      if (decision.action === 'ask') {
        const { onPolicyAsk } = this.options;
        const approved = onPolicyAsk !== undefined && await call.judged(async (cardTurn) => {
          await cardTurn();
          return onPolicyAsk(askRequest, decision);
        });
        if (!approved) {
          return {
            ok: false,
            error: `Policy blocked tool "${name}" (approval required): ${decision.reason}`,
          };
        }
      }
      if (decision.isolateNetwork !== undefined) {
        policyIsolateNetwork = decision.isolateNetwork;
      }
    }

    if (ctx.signal.aborted) {
      return { ok: false, error: `"${name}" was not run: the script had already been stopped.` };
    }
    const postCtx = this.withLiveContainment(ctx);
    const effectiveIsolateNetwork: boolean | undefined =
      postCtx.isolateNetwork === true || policyIsolateNetwork === true
        ? true
        : (policyIsolateNetwork ?? postCtx.isolateNetwork);
    const subCtx: ToolExecutionContext = {
      ...postCtx,
      confirmedByUser,
      ...(effectiveIsolateNetwork !== undefined ? { isolateNetwork: effectiveIsolateNetwork } : {}),
    };

    const res = await tool.execute(effectiveInput, subCtx);
    return res.ok ? { ok: true, output: res.output } : { ok: false, error: toolFailureText(name, res) };
  }
}

// ---------------------------------------------------------------------------
// Core `python_ptc` Tool Wrapper
// ---------------------------------------------------------------------------

export function createPythonPtcTool(
  manager: PythonPtcKernelManager,
): CoreToolDefinition<{
  code: string;
  bindings?: Record<string, unknown> | undefined;
  timeout_ms?: number | undefined;
  requireSandbox?: boolean | undefined;
  isolateNetwork?: boolean | undefined;
}> {
  return {
    name: 'python_ptc',
    riskClass: 'exec',
    description:
      'Execute Python 3 code in a persistent per-session contained kernel with policy-gated host tool callbacks (`call_tool(name, args)` / `tools.<name>(...)`). Threads can call tools: those that only read and changes of different files run side by side, commands and all others one after the other. When variables of earlier scripts are gone, the output says so.',
    inputSchema: z.object({
      code: z.string().min(1).describe('Python 3 source code to run in the persistent session kernel'),
      bindings: z.record(z.unknown()).optional().describe('Optional JSON bindings injected into the kernel namespace'),
      timeout_ms: z.number().int().positive().max(300_000).optional().describe('Evaluation timeout in ms, not counting the time while a tool it called works or waits for approval'),
      requireSandbox: z.boolean().optional().describe('Fail closed if no OS sandbox backend is available'),
      isolateNetwork: z.boolean().optional().describe('Disable network access inside the OS sandbox'),
    }),
    describeActivity(input) {
      const firstLine = firstChars(input.code.trim().split('\n', 1)[0] ?? 'script', 60);
      return { label: `Python PTC: ${firstLine}` };
    },
    async execute(input, ctx) {
      const brought = keepScriptFiles(ctx);
      const res = await manager.eval(
        {
          code: input.code,
          bindings: input.bindings,
          timeoutMs: input.timeout_ms,
          requireSandbox: input.requireSandbox,
          isolateNetwork: input.isolateNetwork,
          filesOfNextCall: brought.nextCall,
        },
        ctx,
      );
      const { images, files } = brought.kept();
      return {
        ok: res.ok,
        output: res.output.trimEnd() || '(no output)',
        ...(images.length > 0 ? { images } : {}),
        ...(files.length > 0 ? { files } : {}),
        ...(res.error !== undefined ? { error: res.error } : {}),
        summary: res.ok
          ? `python_ptc ok (${res.toolCalls} tool call${res.toolCalls === 1 ? '' : 's'})`
          : `python_ptc error`,
      };
    },
  };
}
