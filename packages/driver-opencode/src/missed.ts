/** What its stream of events did not tell, because it was not open or had broken off: OpenCode tells nothing twice. */
import type { OpenCodeEvent } from './event-stream.ts';
import { messagePages, type OpenCodeMessage } from './message-pages.ts';
import { discardBody, encodeSafePathSegment, requestOpenCode, withAnswerLimit, type OpenCodeServer } from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

/** The event in which messages that were read afterwards go the way of the events that were missed. */
export const MISSED_MESSAGES = 'goodvibes.missed-messages';

/** Enough for a pause of a few seconds; what goes further back is read after it. */
const RECENT_MESSAGES = 20;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** OpenCode works on a reply no longer, and its end is not there. */
export const cutReplyError = (): Error => new Error('OpenCode ended before its reply was complete.');

export const silentError = (): Error => new Error('OpenCode no longer answers, so its reply was stopped.');

/** Whether the reply in these messages has no end, although OpenCode does not work on it any more. */
export function isCutShort(messages: readonly OpenCodeMessage[]): boolean {
  const newest = messages.findLast(({ info }) => info['role'] === 'assistant');
  if (!newest) return true;
  const { info, parts } = newest;
  if (info['error']) return false;
  if (record(info['time'])['completed'] === undefined) return true;
  // After its calls OpenCode asks the model again, unless one was refused.
  const calls = parts.filter(({ type }) => type === 'tool');
  return info['finish'] === 'tool-calls' && calls.length > 0 && calls.every(({ state }) => record(state)['status'] === 'completed');
}

/** What stands between GoodVibes and the server answers with these when it does not get through to it. */
const NOT_REACHED: ReadonlySet<number> = new Set([502, 503, 504]);

/** What the server answers, or undefined when it has no such thing. Rejects when the server cannot be reached. */
export async function readAnswer(server: OpenCodeServer, path: string, signal: AbortSignal): Promise<unknown> {
  const response = await requestOpenCode(server, 'GET', path, { signal: withAnswerLimit(signal) });
  if (NOT_REACHED.has(response.status)) {
    await discardBody(response);
    throw new Error(`OpenCode cannot be reached (${response.status}).`);
  }
  if (!response.ok || !(response.headers.get('content-type') ?? '').includes('json')) {
    await discardBody(response);
    return undefined;
  }
  return response.json();
}

/** A list the server gives, or undefined when it has none. */
export async function readList(server: OpenCodeServer, path: string, signal: AbortSignal): Promise<readonly Fields[] | undefined> {
  const answer = await readAnswer(server, path, signal);
  const list = Array.isArray(answer) ? answer : record(answer)['data'];
  return Array.isArray(list) ? list.map(record) : undefined;
}

export interface OpenRequests {
  /** The requests as the events that would have told of them. */
  readonly events: readonly OpenCodeEvent[];
  /** Whether the server is known to wait for this one no longer. */
  readonly isGone: (requestId: string) => boolean;
}

/** What OpenCode 1 waits for in this folder, in every session. */
export async function readOpenRequests(server: OpenCodeServer, signal: AbortSignal): Promise<OpenRequests> {
  const [permissions, questions] = await Promise.all([
    readList(server, '/permission', signal),
    readList(server, '/question', signal),
  ]);
  return openRequests(
    permissions?.map((data) => ({ type: 'permission.asked', requestId: data['id'], data })),
    questions?.map((data) => ({ type: 'question.asked', requestId: data['id'], data })),
  );
}

/** Each list is undefined when the server does not give it. */
export function openRequests(
  ...lists: ReadonlyArray<ReadonlyArray<OpenCodeEvent & { readonly requestId: unknown }> | undefined>
): OpenRequests {
  const all = lists.flatMap((list) => list ?? []);
  const isKnown = !lists.includes(undefined);
  return { events: all, isGone: (id) => isKnown && !all.some(({ requestId }) => requestId === id) };
}

/** The newest messages of a conversation, from the last one `isFrom` picks on; none when it picks none. */
export async function readMessagesFrom(
  server: OpenCodeServer,
  sessionId: string,
  isFrom: (message: OpenCodeMessage) => boolean,
  signal: AbortSignal,
): Promise<readonly OpenCodeMessage[]> {
  const read: Array<readonly OpenCodeMessage[]> = [];
  const pages = messagePages(server, encodeSafePathSegment(sessionId, 'sessionId'), {
    atOnce: RECENT_MESSAGES,
    signalOf: () => withAnswerLimit(signal),
  });
  for await (const { messages } of pages) {
    const first = messages.findLastIndex(isFrom);
    read.push(messages.slice(Math.max(first, 0)));
    if (first >= 0) return read.toReversed().flat();
  }
  return [];
}
