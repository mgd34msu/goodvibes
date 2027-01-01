/**
 * What OpenCode goes on with after the call that began it: commands, and helpers, which work in conversations of their
 * own. The row of such a call gets its result once that has ended. OpenCode 1 does this only with helpers.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { firstChars, type ToolOutput } from '@goodvibes/contracts';
import { endedWithProgram, type DriverCallOutcome, type DriverCallResult, type DriverOpenCall } from '@goodvibes/driver-core';
import { readNewestMessageV1 } from './external-messages.ts';
import { isCutShort, readAnswer } from './missed-events.ts';
import { isHelperReport } from './message-ownership.ts';
import type { OpenCodeGeneration, OpenCodeServer } from './session-controls.ts';
import { finishedCall } from './tool-display.ts';
import { reasonOf } from './v2.ts';
import { readNewestMessages, readShell, readShellOutput, type ShellOutput } from './v2-missed-events.ts';

type Fields = Readonly<Record<string, unknown>>;

/** GoodVibes keeps no more than about this of an output, without its middle. */
const START_BYTES = 150 * 1024;
const END_BYTES = 100 * 1024;
/** The end of a helper's work, what it said last, and what can stand between them. */
const LAST_MESSAGES = 5;

const ENDED_WITH_OPENCODE = endedWithProgram('OpenCode');

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** OpenCode's id of the command or helper that goes on after a finished call; undefined when nothing does. */
export function leftBy(metadata: unknown): string | undefined {
  // The last two are of OpenCode 1.
  const { status, shellID, sessionID, background, sessionId } = record(metadata);
  const ids = status === 'running' ? [shellID, sessionID] : background === true ? [sessionId] : [];
  return ids.find((id): id is string => typeof id === 'string');
}

/** What OpenCode 1 writes into a conversation when a helper has ended: which one, and how. */
function reportIn(part: Fields): { readonly nativeId: string; readonly told: Fields } | undefined {
  if (!isHelperReport(part)) return undefined;
  const [, nativeId, state] = /^<task id="([^"]+)" state="([^"]+)">/u.exec(String(part['text'])) ?? [];
  const said = /\n<task_(?:result|error)>\n([\s\S]*)\n<\/task_(?:result|error)>\n<\/task>\s*$/u.exec(String(part['text']))?.[1];
  return nativeId === undefined ? undefined : { nativeId, told: { outcome: state, said: said?.replace(/^Subagent failed \(task_id: [^)]*\): /u, '') ?? '' } };
}

/** A helper has the id of its conversation. */
const isHelper = (nativeId: string): boolean => nativeId.startsWith('ses');

const asOutput = (text: string | undefined): { readonly output?: ToolOutput } => (text ? { output: { kind: 'text', text } } : {});

const STOPPED = { status: 'cancelled', detail: 'Stopped' } as const;

/** What an ended command says of itself: its exit code, or what ended it. */
function outcomeOfShell({ status, exit, signal }: Fields, text: string | undefined): DriverCallOutcome {
  const output = asOutput(text);
  if (typeof exit === 'number') return { ...finishedCall({ exit }, text || (text === '' ? '(no output)' : exit === 0 ? 'exit 0' : undefined)), ...output };
  if (status === 'timeout') return { status: 'error', detail: 'Ended at its time limit', ...output };
  if (status === 'killed') return { ...STOPPED, ...output };
  return { status: 'error', detail: typeof signal === 'string' ? `Ended by ${signal}` : 'Ended. OpenCode did not say how.', ...output };
}

const outcomeOfReport = (isDone: boolean, said: string): DriverCallOutcome =>
  (isDone ? { ...finishedCall(undefined, said), ...asOutput(said) } : { status: 'error', detail: firstChars(said, 200), ...asOutput(said) });

/** How a command or helper ended by the message, or the part of one, in which OpenCode tells its model of that. */
export function reportedEnd(said: Fields): { readonly nativeId: string; readonly outcome: DriverCallOutcome } | undefined {
  const first = reportIn(said);
  if (first) return { nativeId: first.nativeId, outcome: outcomeOfReport(first.told['outcome'] === 'completed', String(first.told['said'])) };
  const { source, shellID, childID, state, exit, signal, timeout } = record(said['metadata']);
  const nativeId = source === 'shell' ? shellID : source === 'subagent' ? childID : undefined;
  if (typeof nativeId !== 'string') return undefined;
  const text = /^<(?:shell|subagent) [\s\S]*?">\n([\s\S]*)\n<\/(?:shell|subagent)>\s*$/u.exec(String(said['text']))?.[1] ?? '';
  if (state === 'cancelled') return { nativeId, outcome: STOPPED };
  if (source === 'subagent') return { nativeId, outcome: outcomeOfReport(state === 'completed', text) };
  // OpenCode has no more of a command that was removed.
  if (state !== 'completed') return { nativeId, outcome: STOPPED };
  // Notes of OpenCode to its model stand behind the output.
  const written = text.replace(/\n\n(?:Command timed out after [^\n]*\n)?(?:Exit code: [^\n]*)?$/u, '').trimEnd();
  return { nativeId, outcome: outcomeOfShell({ status: timeout === true ? 'timeout' : 'exited', exit, signal }, written) };
}

interface LeftPlace {
  readonly server: OpenCodeServer;
  readonly generation: OpenCodeGeneration;
  readonly cwd: string;
  /** Where the OpenCode that ran it keeps what its commands write; undefined for one the user runs. */
  readonly storeFolder: string | undefined;
  readonly signal: AbortSignal;
}

/**
 * What became of it by what the server knows, or tells just now with `told`; undefined when the server has no end of it.
 * Rejects when the server cannot be reached.
 */
async function outcomeOf(place: LeftPlace, nativeId: string, told: Fields = {}): Promise<DriverCallOutcome | 'running' | undefined> {
  const { server, generation, cwd, signal } = place;
  if (generation === 'v1') return outcomeOfFirstHelper(place, nativeId, told);
  if (isHelper(nativeId)) return outcomeOfHelper(await readNewestMessages(server, nativeId, LAST_MESSAGES, signal), told['outcome']);
  // The event does not name the signal that ended a command.
  const isSaid = typeof told['exit'] === 'number' || (told['status'] !== undefined && told['status'] !== 'exited');
  const how = isSaid ? told : await readShell(server, cwd, nativeId, signal);
  const { status } = how;
  if (status === undefined || status === 'running') return status;
  const text = await wholeOutput((from, bytes) => readShellOutput(server, cwd, nativeId, { from, bytes }, signal)).catch(() => undefined)
    ?? await keptOutput(place, nativeId);
  return outcomeOfShell(how, text);
}

function outcomeOfHelper(newestFirst: readonly Fields[], told: unknown): DriverCallOutcome | undefined {
  const [newest] = newestFirst;
  const end = newest?.['type'] === 'idle' ? newest : undefined;
  const outcome = told ?? end?.['outcome'];
  if (outcome === undefined) return undefined;
  const parts = newestFirst.find(({ type }) => type === 'assistant')?.['content'];
  const text = (Array.isArray(parts) ? parts.map(record) : []).flatMap((part) => (part['type'] === 'text' ? [String(part['text'] ?? '')] : [])).join('\n\n');
  const output = asOutput(text);
  if (outcome === 'succeeded') return { ...finishedCall(undefined, text), ...output };
  if (outcome === 'interrupted') return { ...STOPPED, ...output };
  return { status: 'error', detail: reasonOf(end?.['error']), ...output };
}

/** The same in OpenCode 1, whose report of a helper has all of it. */
async function outcomeOfFirstHelper({ server, cwd, signal }: LeftPlace, nativeId: string, { outcome, said }: Fields): Promise<DriverCallOutcome | undefined> {
  if (typeof said === 'string') return outcomeOfReport(outcome === 'completed', said);
  const newest = await readNewestMessageV1({ server, conversationId: nativeId, cwd, signal });
  const text = (newest?.parts ?? []).flatMap((part) => (part['type'] === 'text' ? [String(part['text'] ?? '')] : [])).join('\n\n');
  const { name, data } = record(newest?.info['error']);
  if (outcome === 'interrupted' || name === 'MessageAbortedError') return { ...STOPPED, ...asOutput(text) };
  if (!newest || isCutShort([newest])) return undefined;
  if (name !== undefined) return { status: 'error', detail: firstChars(String(record(data)['message'] ?? name), 200), ...asOutput(text) };
  return outcomeOfReport(true, text);
}

/** The OpenCode that ran it has ended, and it with that. */
async function lostOutcome(place: LeftPlace, nativeId: string): Promise<DriverCallOutcome> {
  return { ...ENDED_WITH_OPENCODE, ...asOutput(isHelper(nativeId) ? undefined : await keptOutput(place, nativeId)) };
}

/** What a command wrote, from the file OpenCode keeps of it. */
async function keptOutput({ storeFolder }: LeftPlace, shellId: string): Promise<string | undefined> {
  if (storeFolder === undefined || !/^\w+$/u.test(shellId)) return undefined;
  const folder = join(storeFolder, 'shell');
  // One folder for each project.
  for (const project of await readdir(folder).catch(() => [])) {
    const file = Bun.file(join(folder, project, `${shellId}.out`));
    if (!(await file.exists())) continue;
    return wholeOutput(async (from, bytes) => ({ text: await file.slice(from, from + bytes).text(), size: file.size })).catch(() => undefined);
  }
  return undefined;
}

async function wholeOutput(read: (from: number, bytes: number) => Promise<ShellOutput | undefined>): Promise<string | undefined> {
  const first = await read(0, START_BYTES + END_BYTES);
  if (!first || first.size <= START_BYTES + END_BYTES) return first?.text;
  const last = await read(first.size - END_BYTES, END_BYTES);
  if (!last) return first.text;
  const start = firstChars(first.text, START_BYTES);
  // It can begin in the middle of a character.
  const end = last.text.replace(/^\uFFFD+/u, '');
  const missing = Math.max(0, first.size - Buffer.byteLength(start) - Buffer.byteLength(end));
  return `${start}\n… ${missing.toLocaleString('en-US')} bytes not kept …\n${end}`;
}

/** What became of calls that were left with an earlier OpenCode, or with one the user runs: there they can still go on. */
export async function resultsOfLeft(place: LeftPlace, calls: readonly DriverOpenCall[]): Promise<readonly DriverCallResult[]> {
  const { server, generation, cwd, signal } = place;
  if (calls.length === 0) return [];
  const active = generation === 'v1'
    ? record(await readAnswer(server, `/session/status?directory=${encodeURIComponent(cwd)}`, signal))
    : record(record(await readAnswer(server, '/api/session/active', signal))['data']);
  const results = await Promise.all(calls.map(async ({ callId, nativeId = '' }): Promise<DriverCallResult[]> => {
    const outcome = !nativeId ? undefined : nativeId in active ? 'running' : await outcomeOf(place, nativeId);
    return outcome === 'running' ? [] : [{ callId, ...(outcome ?? await lostOutcome(place, nativeId)) }];
  }));
  return results.flat();
}

interface LeftCall {
  readonly nativeId: string;
  /** The conversation has a row for it. */
  isShown: boolean;
  /** Set once it has ended; undefined comes of it when nobody could say how. */
  outcome?: Promise<DriverCallOutcome | undefined>;
  /** Its end could not be read once, and is read again. */
  isReadAgain?: boolean;
}

export class OpenCodeLeftCalls {
  private readonly calls = new Map<string, LeftCall>();
  /** The parts of messages in which OpenCode 1 has reported helpers, and what came before the row of its call. */
  private readonly reports = new Set<unknown>();
  private readonly early = new Map<string, Fields>();
  /** Helpers whose end was found before OpenCode 1 reported it. They can have got a further task when it does. */
  private readonly unreported = new Set<string>();

  constructor(private readonly input: LeftPlace & {
    /** Whether GoodVibes is ending OpenCode, and with it all it runs. */
    readonly isEnding: () => boolean;
    readonly tell: (result: DriverCallResult) => void;
    /** Told when an end could not be read, although the stream of events is open: that can be dead as well. */
    readonly onUnread?: () => void;
  }, earlier: readonly DriverOpenCall[]) {
    for (const { callId, nativeId = '' } of earlier) this.calls.set(callId, { nativeId, isShown: true });
  }

  get isEmpty(): boolean {
    return this.calls.size === 0;
  }

  /** Whether a call of the conversation itself began this command or helper. */
  has(nativeId: string): boolean {
    return [...this.calls.values()].some((call) => call.nativeId === nativeId);
  }

  openCalls(): readonly DriverOpenCall[] {
    return [...this.calls].flatMap(([callId, { nativeId, isShown }]) => (isShown ? { callId, nativeId } : []));
  }

  /** A call is over and what it began goes on. It gets its row later when no reply shows it yet. */
  leave(callId: string, nativeId: string, { isShown, isRunning }: { readonly isShown: boolean; readonly isRunning: boolean }): void {
    const known = this.calls.get(callId);
    if (known) {
      known.isShown ||= isShown;
      void this.settle(callId, known);
      return;
    }
    const isAgain = this.has(nativeId);
    const call: LeftCall = { nativeId, isShown };
    this.calls.set(callId, call);
    // Its end can have been told before. Of a helper that got a further task, the end of the one before would be found.
    if (!isRunning && !isAgain) this.look(callId, call, !isHelper(nativeId));
    const told = this.early.get(nativeId);
    this.early.delete(nativeId);
    if (told) this.end(nativeId, told);
  }

  /** Takes a part of a message of the conversation: OpenCode 1 tells only there that a helper has ended. It can send it twice. */
  note(part: Fields): void {
    const report = reportIn(part);
    if (!report || this.reports.has(part['id'])) return;
    this.reports.add(part['id']);
    const { nativeId, told } = report;
    if (this.unreported.delete(nativeId)) return;
    if (this.has(nativeId)) this.end(nativeId, told);
    else this.early.set(nativeId, told);
  }

  /** What has no row yet never gets one. */
  dropUnshown(): void {
    for (const [callId, { isShown }] of this.calls) if (!isShown) this.calls.delete(callId);
  }

  /** OpenCode tells that a command or a helper has ended. */
  end(nativeId: string, told: Fields): void {
    // What OpenCode ends because it is ended itself is told of then.
    if (this.input.isEnding() && typeof told['exit'] !== 'number') return;
    for (const [callId, call] of this.calls) {
      if (call.nativeId !== nativeId || call.outcome) continue;
      const outcome = outcomeOf(this.input, nativeId, told).then((how) => (how === 'running' ? undefined : how));
      void this.setOutcome(callId, call, outcome);
      outcome.catch(() => { this.readAgain(call); });
    }
  }

  /** Ends a command or a helper with `end`. What it wrote is read before: OpenCode forgets that of a command it removes. */
  async stop(nativeId: string, end: () => Promise<void>): Promise<void> {
    const calls = [...this.calls].filter(([, call]) => call.nativeId === nativeId && !call.outcome);
    const stopped = (async () => {
      const told = isHelper(nativeId) ? { outcome: 'interrupted' } : { status: 'killed' };
      const outcome = calls.length > 0 ? await outcomeOf(this.input, nativeId, told).catch(() => undefined) : undefined;
      await end();
      return outcome === 'running' ? undefined : outcome;
    })();
    await Promise.all([stopped, ...calls.map(([callId, call]) => this.setOutcome(callId, call, stopped))]);
  }

  /** Looks for what has ended without a word; `isRunning` is undefined where that isn't known. */
  lookForEnds(isRunning: (nativeId: string, isHelper: boolean) => boolean | undefined): void {
    for (const [callId, call] of this.calls) {
      if (!call.outcome && isRunning(call.nativeId, isHelper(call.nativeId)) === false) this.look(callId, call, true);
    }
  }

  /** OpenCode is gone, and all of it with that. Resolves when each has been told. */
  async endAll(): Promise<void> {
    await Promise.all([...this.calls].map(([callId, call]) => {
      const before = call.outcome;
      return this.setOutcome(callId, call, (async () => (await before) ?? lostOutcome(this.input, call.nativeId))());
    }));
  }

  private look(callId: string, call: LeftCall, isOver: boolean): void {
    const { nativeId } = call;
    void (nativeId ? outcomeOf(this.input, nativeId) : Promise.resolve(undefined))
      .then(async (outcome) => {
        const how = outcome ?? (isOver ? await lostOutcome(this.input, nativeId) : 'running');
        if (how === 'running' || call.outcome || this.calls.get(callId) !== call) return;
        // One that was stopped is not reported.
        if (this.input.generation === 'v1' && how.status !== 'cancelled') this.unreported.add(nativeId);
        await this.setOutcome(callId, call, Promise.resolve(how));
      })
      .catch(() => { this.readAgain(call); });
  }

  /** It is looked for again each time the stream of events opens, and once that is not waited for. */
  private readAgain(call: LeftCall): void {
    if (call.isReadAgain) return;
    call.isReadAgain = true;
    this.input.onUnread?.();
  }

  private setOutcome(callId: string, call: LeftCall, outcome: Promise<DriverCallOutcome | undefined>): Promise<void> {
    call.outcome = outcome.catch(() => undefined);
    return this.settle(callId, call);
  }

  private async settle(callId: string, call: LeftCall): Promise<void> {
    const { outcome } = call;
    const how = await outcome;
    // It can have been set anew meanwhile, or told.
    if (!outcome || call.outcome !== outcome || this.calls.get(callId) !== call) return;
    if (!how) delete call.outcome;
    else if (call.isShown) {
      this.calls.delete(callId);
      this.input.tell({ callId, ...how });
    }
  }
}
