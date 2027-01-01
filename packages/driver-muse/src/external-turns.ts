/**
 * The turns the user has added to a conversation in Muse itself. While a Muse of GoodVibes has the conversation open, no
 * other writes in it: it is read once each time it is opened, or by a Muse that only reads.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  folderOfDay,
  hasNewTurn,
  newestIn,
  StoredMessages,
  timeOfId,
  writtenAt,
  type AddedMessages,
  type KnownPosition,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import { record, records, time, words, type Json } from './fields.ts';
import { sentIn } from './stored-files.ts';
import { putItem, type ItemSources } from './stored-items.ts';
import { resultOfLeft } from './tool-calls.ts';

const DAY_MS = 86_400_000;
const MARK_CHARS = 12;

const markOf = (sessionId: string, start: string): string =>
  createHash('sha256').update(`${sessionId} ${start}`).digest('hex').slice(0, MARK_CHARS);

/** Muse calls a turn by the id of the request that began it: the end of the id tells which ones a session of GoodVibes began. */
export function newTurnId(sessionId: string): string {
  const start = Bun.randomUUIDv7().slice(0, -MARK_CHARS);
  return `${start}${markOf(sessionId, start)}`;
}

const isOurs = (sessionId: string, turnId: string): boolean =>
  turnId.endsWith(markOf(sessionId, turnId.slice(0, -MARK_CHARS)));

/** The place behind this item. `readAt`: when Muse had last written what was read. */
export function positionOf(item: Json | undefined, readAt: number | undefined): KnownPosition | undefined {
  return item && { lastId: words(item['turnId']), at: Math.max(time(item['recordedAt']) ?? 0, readAt ?? 0) };
}

/** `read` is what Muse answers when it is asked for the whole conversation. */
export async function addedIn(read: Json, { sessionId, cwd, known, readAt, readOutput, openCalls }: {
  /** GoodVibes' session. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly known: KnownPosition;
  readonly readAt: number | undefined;
  readonly readOutput: ItemSources['readOutput'];
  /** Calls that went on after their reply when Muse was ended. */
  readonly openCalls: readonly string[];
}): Promise<AddedMessages> {
  const items = records(record(read['history'])['items']).filter((item) => words(item['turnId']) !== undefined);
  const results = await Promise.all(openCalls.map(async (callId) => (
    { callId, ...await resultOfLeft(readOutput, items.find(({ itemId }) => itemId === callId), cwd) }
  )));
  const isKnown = (item: Json): boolean => {
    const at = time(item['recordedAt']);
    return item['turnId'] === known.lastId || (at === undefined ? known.lastId === undefined : at <= known.at);
  };
  const from = items.findLastIndex(isKnown) + 1;
  // What was left out for its size here would never be seen.
  const said = new StoredMessages(Number.POSITIVE_INFINITY);
  const sent = await sentIn(read, items.slice(from).filter(({ kind }) => kind === 'userMessage'));
  const pace = new Pace();
  let isTheirs = false;
  /** Where the last turn begins that has a message of the user. */
  let begin = from;
  for (const [i, item] of items.entries()) {
    if (i < from) continue;
    const turnId = String(item['turnId']);
    // What Muse did by itself goes with the turn before it.
    if (item['kind'] === 'userMessage' && items[i - 1]?.['turnId'] !== turnId) {
      isTheirs = !isOurs(sessionId, turnId);
      begin = i;
    }
    if (isTheirs) await putItem(said, item, `plan-${begin}`, { sent, readOutput, cwd });
    if (pace.isDue()) await pace.rest();
  }
  const { messages } = said.finish({ cwd });
  const lastEnded = words(record(read['lastTurn'])['turnId']);
  if (isTheirs && lastEnded !== undefined && !items.slice(begin).some(({ turnId }) => turnId === lastEnded)) {
    const unfinished = messages.findLast(({ role }) => role === 'user')?.nativeId;
    return {
      messages,
      unfinished: unfinished === undefined ? [] : [unfinished],
      position: (begin > from ? positionOf(items[begin - 1], undefined) : undefined) ?? known,
      results,
    };
  }
  return {
    messages,
    unfinished: [],
    position: positionOf(items.at(-1), readAt) ?? { ...known, at: Math.max(known.at, readAt ?? 0) },
    results,
  };
}

/** The turn that was begun last, by Muse's record of the conversation. */
const newestTurnIn = (path: string): Promise<string | undefined> => newestIn(path, '"started"', (line) => {
  const { kind, event, run_id: turnId } = record(record(line)['payload']);
  return kind === 'run' && record(event)['kind'] === 'started' ? words(turnId) : undefined;
});

/** Muse files a record by the day the conversation began. By another time zone that can be the day before or after. */
export async function recordOf(homes: readonly string[], conversationId: string): Promise<string | undefined> {
  const beganAt = timeOfId(conversationId);
  if (beganAt === undefined) return undefined;
  for (const home of homes) {
    for (const days of [0, -1, 1]) {
      const day = new Date(beganAt + days * DAY_MS);
      const path = join(folderOfDay(join(home, 'sessions'), day), conversationId, 'session.jsonl');
      if (await writtenAt(path) !== undefined) return path;
    }
  }
  return undefined;
}

/** Whether the conversation has gone on since. One that has no record there is read when it is opened. */
export const hasGoneOn = async (homes: readonly string[], conversationId: string, known: KnownPosition): Promise<boolean> =>
  hasNewTurn(await recordOf(homes, conversationId), known, newestTurnIn);
