/**
 * The turns the user has added to a thread in Codex itself. While a program of GoodVibes has the thread open, Codex lets no
 * other write in it: it is asked when it is opened and while it has let go of the thread, or a Codex that only reads.
 */
import {
  hasNewTurn,
  StoredMessages,
  type AddedMessages,
  type DriverCallOutcome,
  type DriverCallResult,
  type DriverOpenCall,
  type KnownPosition,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import type { Fields } from './fields.ts';
import { putTurn } from './stored-turns.ts';
import { newestTurnIn, recordOf } from './thread-record.ts';
import { records, time, turnsOf, type AskCodex } from './thread-turns.ts';
import { ENDED_WITH_CODEX, leftCommandResult } from './tool-display.ts';

const endOf = (turn: Fields): number => time(turn['completedAt']) ?? time(turn['startedAt']) ?? 0;

/** The place in the thread where this turn is the last. `readAt`: when Codex had last written what was read. */
export const positionOf = (turn: Fields, readAt: number | undefined): KnownPosition => ({
  lastId: String(turn['id']),
  at: Math.max(endOf(turn), readAt ?? 0),
});

export async function readAddedTurns({
  ask, threadId, cwd, known, readAt, isKnown,
}: {
  readonly ask: AskCodex;
  readonly threadId: string;
  readonly cwd: string;
  readonly known: KnownPosition;
  readonly readAt: number | undefined;
  /** Whether GoodVibes has the turn already. */
  readonly isKnown: (turnId: string) => boolean;
}): Promise<AddedMessages> {
  const newestFirst: Fields[] = [];
  // Codex gives whole seconds. Only without an id to look for does the time alone decide.
  const oldest = known.lastId === undefined ? known.at : known.at - 1000;
  for await (const turn of turnsOf(ask, threadId, { from: 'newest', atFirst: 1 })) {
    if (turn['id'] === known.lastId || endOf(turn) <= oldest) break;
    newestFirst.push(turn);
  }
  const added = newestFirst.toReversed().filter(({ id }) => !isKnown(String(id)));
  // What was left out for its size here would never be seen.
  const said = new StoredMessages(Number.POSITIVE_INFINITY);
  const pace = new Pace();
  for (const turn of added) await putTurn(said, turn, cwd, pace);
  const { messages } = said.finish({ cwd });
  const newest = newestFirst[0];
  // A Codex that only reads calls a turn interrupted that another one is still at.
  if (newest && newest === added.at(-1) && time(newest['completedAt']) === undefined) {
    const before = newestFirst[1];
    // One that was added to the reply has the id of the turn in front of its own.
    const unfinished = messages.flatMap(({ role, nativeId }) => (role === 'user' && nativeId && nativeId.split(' ', 1)[0] === newest['id'] ? nativeId : []));
    return { messages, unfinished, position: before ? positionOf(before, undefined) : known };
  }
  return {
    messages,
    unfinished: [],
    position: newest ? positionOf(newest, readAt) : { ...known, at: Math.max(known.at, readAt ?? 0) },
  };
}

/** What became of commands the thread was left with, now that the Codex which ran them has ended. */
export async function resultsOfCalls(ask: AskCodex, threadId: string, calls: readonly DriverOpenCall[], cwd: string): Promise<readonly DriverCallResult[]> {
  const turnIds = new Map(calls.map(({ callId, nativeId }) => [callId, nativeId]));
  const results = new Map<string, DriverCallOutcome>();
  if (calls.length > 0) {
    for await (const turn of turnsOf(ask, threadId, { from: 'newest', atFirst: 1 })) {
      const stored = new Map(records(turn['items']).map((item) => [item['id'], item]));
      for (const [callId, turnId] of turnIds) {
        const item = stored.get(callId);
        // A command Codex had no time to store ended with it.
        if (item || turnId === turn['id']) results.set(callId, item ? leftCommandResult(item, cwd, true) : ENDED_WITH_CODEX);
      }
      if (results.size === turnIds.size) break;
    }
  }
  return calls.map(({ callId }) => ({ callId, ...(results.get(callId) ?? ENDED_WITH_CODEX) }));
}

/** Whether the thread has gone on since, by Codex' record of it. One that has no record there is read when it is opened. */
export const hasGoneOn = async (codexHome: string, threadId: string, known: KnownPosition): Promise<boolean> =>
  hasNewTurn(await recordOf(codexHome, threadId), known, newestTurnIn);
