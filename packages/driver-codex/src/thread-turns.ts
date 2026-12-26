/** The turns of a thread, asked of Codex in parts where it gives them: a long thread is too much for one answer. */
import { TooLargeError } from '@goodvibes/sandbox';
import { CodexRefusalError } from './app-server.ts';
import { list, record, words, type Fields } from './fields.ts';

const TURNS_AT_ONCE = 50;
const ITEMS_AT_ONCE = 200;
const UNKNOWN_REQUEST = /unknown (?:variant|method|request)|method not found|unsupported method/i;

export type AskCodex = (method: string, params: Fields) => Promise<unknown>;

export const isUnknownRequest = (err: unknown): boolean => err instanceof CodexRefusalError && UNKNOWN_REQUEST.test(err.message);

export const records = (value: unknown): readonly Fields[] => list(value).map(record).filter((entry) => entry !== undefined);

/** Codex gives times in seconds. */
export const time = (seconds: unknown): number | undefined =>
  typeof seconds === 'number' && seconds > 0 ? Math.round(seconds * 1000) : undefined;

/** `atFirst` is how many the first answer has at most, for one who mostly needs no more. */
export async function* turnsOf(
  ask: AskCodex,
  threadId: string,
  { from, atFirst = TURNS_AT_ONCE }: { readonly from: 'oldest' | 'newest'; readonly atFirst?: number },
): AsyncGenerator<Fields> {
  const order = { sortDirection: from === 'oldest' ? 'asc' : 'desc' };
  const size = { atOnce: atFirst };
  let cursor: string | undefined;
  let itemsByTurn: ReadonlyMap<string, readonly unknown[]> | undefined;
  do {
    let page: Fields | undefined;
    try {
      page = await pageOf(ask, 'thread/turns/list', { threadId, itemsView: 'full', ...order, ...(cursor ? { cursor } : {}) }, size);
    } catch (err) {
      if (cursor || !isUnknownRequest(err)) throw err;
      const whole = record(await ask('thread/read', { threadId, includeTurns: true }));
      const turns = records(record(whole?.['thread'])?.['turns']);
      yield* from === 'oldest' ? turns : turns.toReversed();
      return;
    }
    if (!cursor && atFirst < TURNS_AT_ONCE) size.atOnce = TURNS_AT_ONCE;
    for (const turn of records(page?.['data'])) {
      const isWhole = turn['itemsView'] === undefined || turn['itemsView'] === 'full';
      if (!isWhole) itemsByTurn ??= await itemsOfTurns(ask, threadId);
      yield isWhole ? turn : { ...turn, items: itemsByTurn?.get(String(turn['id'])) ?? turn['items'] };
    }
    const next = words(page?.['nextCursor']);
    cursor = next === cursor ? undefined : next;
  } while (cursor);
}

async function itemsOfTurns(ask: AskCodex, threadId: string): Promise<ReadonlyMap<string, readonly unknown[]>> {
  const byTurn = new Map<string, unknown[]>();
  const size = { atOnce: ITEMS_AT_ONCE };
  let cursor: string | undefined;
  do {
    const page = await pageOf(ask, 'thread/items/list', { threadId, sortDirection: 'asc', ...(cursor ? { cursor } : {}) }, size);
    for (const { turnId, item } of records(page?.['data'])) {
      const items = byTurn.get(String(turnId)) ?? [];
      items.push(item);
      byTurn.set(String(turnId), items);
    }
    const next = words(page?.['nextCursor']);
    cursor = next === cursor ? undefined : next;
  } while (cursor);
  return byTurn;
}

/** Asks for fewer at once, from then on, when they are too large together. */
async function pageOf(ask: AskCodex, method: string, params: Fields, size: { atOnce: number }): Promise<Fields | undefined> {
  while (true) {
    try {
      return record(await ask(method, { ...params, limit: size.atOnce }));
    } catch (err) {
      if (!(err instanceof TooLargeError) || size.atOnce === 1) throw err;
      size.atOnce = Math.ceil(size.atOnce / 4);
    }
  }
}
