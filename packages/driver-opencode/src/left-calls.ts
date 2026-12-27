/**
 * What OpenCode 2 goes on with after the call that began it: commands, and helpers, which work in conversations of their
 * own. The row of such a call gets its result once that has ended.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { firstChars, type ToolOutput } from '@goodvibes/contracts';
import { endedWithProgram, type DriverCallOutcome, type DriverCallResult, type DriverOpenCall } from '@goodvibes/driver-core';
import { readAnswer } from './missed.ts';
import type { OpenCodeServer } from './session-controls.ts';
import { reasonOf } from './v2.ts';
import { readNewestMessages, readShell, readShellOutput, type ShellOutput } from './v2-missed.ts';

type Fields = Readonly<Record<string, unknown>>;

/** GoodVibes keeps no more than about this of an output, without its middle. */
const START_BYTES = 150 * 1024;
const END_BYTES = 100 * 1024;
const MAX_DETAIL_CHARS = 200;
/** The end of a helper's work, what it said last, and what can stand between them. */
const LAST_MESSAGES = 5;

const ENDED_WITH_OPENCODE = endedWithProgram('OpenCode');

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** OpenCode's id of the command or helper that goes on after a finished call; undefined when nothing does. */
export function leftBy(metadata: unknown): string | undefined {
  const { status, shellID, sessionID } = record(metadata);
  return status === 'running' ? [shellID, sessionID].find((id): id is string => typeof id === 'string') : undefined;
}

/** A helper has the id of its conversation. */
const isHelper = (nativeId: string): boolean => nativeId.startsWith('ses');

const asOutput = (text: string | undefined): { readonly output?: ToolOutput } => (text ? { output: { kind: 'text', text } } : {});

interface LeftPlace {
  readonly server: OpenCodeServer;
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
  const { server, cwd, signal } = place;
  if (isHelper(nativeId)) return outcomeOfHelper(await readNewestMessages(server, nativeId, LAST_MESSAGES, signal), told['outcome']);
  // The event does not name the signal that ended a command.
  const isSaid = typeof told['exit'] === 'number' || (told['status'] !== undefined && told['status'] !== 'exited');
  const { status, exit, signal: endedBy } = isSaid ? told : await readShell(server, cwd, nativeId, signal);
  if (status === undefined || status === 'running') return status;
  const text = await wholeOutput((from, bytes) => readShellOutput(server, cwd, nativeId, { from, bytes }, signal)).catch(() => undefined)
    ?? await keptOutput(place, nativeId);
  const output = asOutput(text);
  if (exit === 0) return { status: 'done', detail: text === undefined ? 'exit 0' : firstChars(text || '(no output)', MAX_DETAIL_CHARS), ...output };
  if (typeof exit === 'number') return { status: 'error', detail: `exit ${exit}`, ...output };
  if (status === 'timeout') return { status: 'error', detail: 'Ended at its time limit', ...output };
  if (status === 'killed') return { status: 'cancelled', detail: 'Stopped', ...output };
  return { status: 'error', detail: typeof endedBy === 'string' ? `Ended by ${endedBy}` : 'Ended. OpenCode did not say how.', ...output };
}

function outcomeOfHelper(newestFirst: readonly Fields[], told: unknown): DriverCallOutcome | undefined {
  const [newest] = newestFirst;
  const end = newest?.['type'] === 'idle' ? newest : undefined;
  const outcome = told ?? end?.['outcome'];
  if (outcome === undefined) return undefined;
  const parts = newestFirst.find(({ type }) => type === 'assistant')?.['content'];
  const text = (Array.isArray(parts) ? parts.map(record) : []).flatMap((part) => (part['type'] === 'text' ? [String(part['text'] ?? '')] : [])).join('\n\n');
  const output = asOutput(text);
  if (outcome === 'succeeded') return { status: 'done', detail: firstChars(text, MAX_DETAIL_CHARS), ...output };
  if (outcome === 'interrupted') return { status: 'cancelled', detail: 'Stopped', ...output };
  return { status: 'error', detail: reasonOf(end?.['error']), ...output };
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
  if (calls.length === 0) return [];
  const active = record(record(await readAnswer(place.server, '/api/session/active', place.signal))['data']);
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
}

export class OpenCodeLeftCalls {
  private readonly calls = new Map<string, LeftCall>();

  constructor(private readonly input: LeftPlace & {
    /** Whether GoodVibes is ending OpenCode, and with it all it runs. */
    readonly isEnding: () => boolean;
    readonly tell: (result: DriverCallResult) => void;
  }, earlier: readonly DriverOpenCall[]) {
    for (const { callId, nativeId = '' } of earlier) this.calls.set(callId, { nativeId, isShown: true });
  }

  get isEmpty(): boolean {
    return this.calls.size === 0;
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
    const isAgain = [...this.calls.values()].some((call) => call.nativeId === nativeId);
    const call: LeftCall = { nativeId, isShown };
    this.calls.set(callId, call);
    // Its end can have been told before. Of a helper that got a further task, the end of the one before would be found.
    if (!isRunning && !isAgain) this.look(callId, call, !isHelper(nativeId));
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
      void this.setOutcome(callId, call, outcomeOf(this.input, nativeId, told).then((outcome) => (outcome === 'running' ? undefined : outcome)));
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
        if (how !== 'running' && !call.outcome) await this.setOutcome(callId, call, Promise.resolve(how));
      })
      // It is looked for again when the stream of events opens the next time.
      .catch(() => {});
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
