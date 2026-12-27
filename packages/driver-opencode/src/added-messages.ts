/**
 * What the user wrote in another OpenCode program that works on the same data, and what that answered. It tells only itself
 * of it, so it is read from the conversation.
 */
import { Database } from 'bun:sqlite';
import {
  idsOfTurns,
  StoredMessages,
  type AddedMessages,
  type AddedMessagesQuestion,
  type KnownPosition,
  type StoredMessage,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import { resultsOfLeft } from './left-calls.ts';
import { createdAt, getFromOpenCode, messagePages, openCodeMessage, positionOf, type OpenCodeMessage } from './message-pages.ts';
import { isCutShort } from './missed.ts';
import { isHelperReport, isMarked, isOfCompaction, typedIn, typedMessage, writtenInV2 } from './own-messages.ts';
import { encodeSafePathSegment, LONGEST_TEXT, withAnswerLimit, type OpenCodeServer } from './session-controls.ts';
import { isStoppedV2, putMessage, putSecondMessage, type LeftInStore, type RunningOpenCode } from './stored-conversations.ts';
import { readNewestMessage, readV2Message, readV2MessagesAfter } from './v2-missed.ts';

type Fields = Readonly<Record<string, unknown>>;

const MESSAGES_AT_ONCE = 20;
/** What is asked of an OpenCode that runs for such questions ends with it. */
const NEVER = new AbortController().signal;

export interface AddedQuestion {
  readonly server: OpenCodeServer;
  /** OpenCode's id of the conversation. */
  readonly conversationId: string;
  /** GoodVibes' session, which the messages it sent are marked with. */
  readonly sessionId: string;
  readonly cwd: string;
  readonly known: KnownPosition;
  /** Whether GoodVibes has the message already, one of the user's side or a reply. */
  readonly isKnown: (messageId: string) => boolean;
  /** Whether `isKnown` knows the replies too: only who was there has seen them. */
  readonly knowsReplies: boolean;
  readonly signal: AbortSignal;
}

/** A message the user wrote, and what the other program did for it. */
interface Written<Message> {
  readonly question: Message;
  readonly replies: Message[];
  /** The last one that belongs to it. */
  last: Message;
  /** GoodVibes has sent a message behind it. */
  isPassed?: boolean;
}

/** How the messages of one generation are read. */
interface Reading<Message> {
  /** Those after a place, the oldest first. Mostly there is nothing, and then one message is all that is read. */
  readonly after: (place: KnownPosition) => Promise<readonly Message[]>;
  /** Undefined when OpenCode no longer has it. */
  readonly one: (id: string) => Promise<Message | undefined>;
  readonly about: (message: Message) => Fields;
  /** `open`: the messages known already whose answer is not. `hasRest`: there is a part of an answer to a message before these. */
  readonly sort: (messages: readonly Message[], open: ReadonlySet<string>) => {
    readonly written: ReadonlyArray<Written<Message>>;
    readonly hasRest: boolean;
  };
  /** Whether something of the answer is still to come. */
  readonly isAtWork: (written: Written<Message>) => boolean;
  /** Whether OpenCode counts the answer as stopped. */
  readonly isStopped?: ((written: Written<Message>) => boolean) | undefined;
  readonly put: (said: StoredMessages, message: Message, planId: string) => void;
}

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

/** Whether nothing from this message back is new. */
const isBefore = ({ lastId, at }: KnownPosition, id: unknown, created: number): boolean =>
  id === lastId || created < at || (lastId === undefined && created === at);

/** `newest` is the message that is the last of all, whoever it is of. */
async function readAdded<Message>(
  { after, one, about, sort, isAtWork, isStopped, put }: Reading<Message>,
  known: KnownPosition,
): Promise<AddedMessages & { readonly newest?: Message | undefined }> {
  const { open } = known;
  const marked = (open?.marks ?? []).map(partsOfMark);
  const hasChanged = async ({ last, end }: ReturnType<typeof partsOfMark>): Promise<boolean> => {
    const now = await one(last);
    return !now || endOf(about(now)) !== end;
  };
  const [since, changed] = await Promise.all([after(known), Promise.all(marked.map(hasChanged))]);
  const openQuestions = new Set(marked.map(({ question }) => question));
  let messages = since;
  let { written, hasRest } = sort(messages, openQuestions);
  let from: KnownPosition = { lastId: known.lastId, at: known.at };
  const isAgain = open !== undefined && (hasRest || written.length > 0 || changed.includes(true));
  if (isAgain) {
    from = open.from;
    messages = await after(from);
    ({ written } = sort(messages, openQuestions));
  }
  const placeBefore = (message: Message): KnownPosition => {
    const before = messages[messages.indexOf(message) - 1];
    return before ? positionOf(about(before)) : from;
  };
  const newest = messages.at(-1);
  const unfinished = written.filter(isAtWork);
  const last = newest && unfinished.at(-1)?.last === newest ? unfinished.at(-1) : undefined;
  // An OpenCode that gets a message calls the answer of another one stopped, which goes on with it all the same.
  const left = written.filter((answer) => answer !== last && (isAtWork(answer) || (answer.isPassed === true && isStopped?.(answer) === true)));
  const stillOpen = open && !isAgain ? open : undefined;
  const marks = [
    ...stillOpen?.marks ?? [],
    ...left.map((answer) => [idOf(about(answer.question)), idOf(about(answer.last)), endOf(about(answer.last))].join(' ')),
  ];
  const position = last ? placeBefore(last.question) : newest ? positionOf(about(newest)) : from;
  return {
    messages: await asStored(written, put),
    unfinished: unfinished.map(({ question }) => idOf(about(question))),
    position: marks.length > 0 ? { ...position, open: { marks, from: stillOpen?.from ?? placeBefore(left[0]!.question) } } : position,
    newest,
  };
}

const idOf = (about: Fields): string => String(about['id']);
/** Changes when the message comes to its end, also to a second one. */
const endOf = (about: Fields): string => String(record(about['time'])['completed'] ?? '');

function partsOfMark(mark: string): { readonly question: string; readonly last: string; readonly end: string } {
  const [question = '', last = '', end = ''] = mark.split(' ');
  return { question, last, end };
}

async function asStored<Message>(
  written: ReadonlyArray<Written<Message>>,
  put: Reading<Message>['put'],
): Promise<readonly StoredMessage[]> {
  // All of it is in memory already, and what was left out here would never be seen.
  const said = new StoredMessages(Number.POSITIVE_INFINITY);
  const pace = new Pace();
  for (const [i, { question, replies }] of written.entries()) {
    for (const message of [question, ...replies]) {
      put(said, message, `plan-${i + 1}`);
      if (pace.isDue()) await pace.rest();
    }
  }
  return said.finish({}).messages;
}

/**
 * The same, asked of an OpenCode that does not have the conversation open. `storeFolder` is where it keeps what commands
 * write, unless the user runs it.
 */
export async function readAddedLater(
  { server, generation }: RunningOpenCode,
  { sessionId, cwd, left, known }: AddedMessagesQuestion,
  storeFolder: string | undefined,
): Promise<AddedMessages> {
  const ofTurns = idsOfTurns(left.turns);
  const added = await (generation === 'v2' ? readAddedV2 : readAddedV1)({
    server, conversationId: left.sessionId, sessionId, cwd, known, isKnown: (id) => ofTurns.has(id), knowsReplies: false, signal: NEVER,
  });
  if (!left.openCalls?.length) return added;
  return { ...added, results: await resultsOfLeft({ server, generation, cwd, storeFolder, signal: NEVER }, left.openCalls) };
}

export function readAddedV1(asked: AddedQuestion): Promise<AddedMessages> {
  const { server, conversationId, known, sessionId, cwd, isKnown, knowsReplies, signal } = asked;
  const isOurs = ({ parts }: OpenCodeMessage): boolean => parts.some((part) => isMarked(part, sessionId));
  const sort: Reading<OpenCodeMessage>['sort'] = (messages, open) => {
    // An old OpenCode does not keep the marks. There only what came after the last known message is certain to be new.
    const from = messages.some(isOurs) ? 0 : messages.findLastIndex(({ info }) => isKnown(String(info['id']))) + 1;
    const written: Array<Written<OpenCodeMessage>> = [];
    const byMessage = new Map<unknown, Written<OpenCodeMessage> | undefined>();
    /** Messages GoodVibes has together with their answers. */
    const settled = new Set<unknown>();
    let hasMadeRoom = false;
    let hasRest = false;
    for (const message of messages.slice(from)) {
      const { info, parts } = message;
      const id = String(info['id']);
      const last = written.at(-1);
      if (info['role'] !== 'user') {
        if (isKnown(id) || settled.has(info['parentID'])) continue;
        hasRest ||= !byMessage.has(info['parentID']);
        // The other program can answer a message of GoodVibes as well, when that comes while it is at work.
        const answer = byMessage.get(info['parentID']) ?? (knowsReplies ? last : undefined);
        if (answer) answer.last = message;
        answer?.replies.push(message);
        continue;
      }
      byMessage.set(id, undefined);
      if (isOurs(message)) continue;
      if (isKnown(id) && !open.has(id)) {
        settled.add(id);
        continue;
      }
      const typed = typedIn(id, parts, sessionId);
      // To make room OpenCode can put the newest message into the conversation a second time.
      const isAgain = hasMadeRoom && last !== undefined && typed?.text === typedIn('', last.question.parts, sessionId)?.text;
      hasMadeRoom = parts.some(isOfCompaction);
      if (typed && !isAgain) {
        const next = { question: message, replies: [], last: message };
        written.push(next);
        byMessage.set(id, next);
      } else if (last) {
        // What OpenCode wrote itself, as the report of a helper, belongs to the reply before.
        byMessage.set(id, last);
        if (parts.some(isHelperReport)) last.replies.push(message);
      }
    }
    return { written, hasRest };
  };
  const left: LeftInStore = new Map();
  return readAdded<OpenCodeMessage>({
    after: async (place) => newMessagesV1(asked, place),
    one: async (id) => {
      const path = `/session/${encodeSafePathSegment(conversationId, 'sessionId')}/message/${encodeSafePathSegment(id, 'messageId')}`;
      const answer = await getFromOpenCode(server, path, { query: { directory: cwd }, maxBytes: LONGEST_TEXT, signal: withAnswerLimit(signal) });
      return answer && openCodeMessage(answer.body);
    },
    about: ({ info }) => info,
    sort,
    isAtWork: ({ replies }) => isCutShort(replies),
    put: (said, { info, parts }, planId) => putMessage(said, info, parts, cwd, planId, left),
  }, known);
}

/** The newest message of a conversation of OpenCode 1. */
export async function readNewestMessageV1({
  server, conversationId, cwd, signal,
}: Pick<AddedQuestion, 'server' | 'conversationId' | 'cwd' | 'signal'>): Promise<OpenCodeMessage | undefined> {
  const answer = await getFromOpenCode(server, `/session/${encodeSafePathSegment(conversationId, 'sessionId')}/message`, {
    query: { directory: cwd, limit: 1 }, maxBytes: LONGEST_TEXT, signal: withAnswerLimit(signal),
  });
  const newest = Array.isArray(answer?.body) ? answer.body.at(-1) : undefined;
  return newest && openCodeMessage(newest);
}

async function newMessagesV1(asked: AddedQuestion, place: KnownPosition): Promise<readonly OpenCodeMessage[]> {
  const { server, conversationId, cwd, signal } = asked;
  const isEnd = ({ info }: OpenCodeMessage): boolean => isBefore(place, info['id'], createdAt(info));
  const newest = await readNewestMessageV1(asked);
  if (!newest || isEnd(newest)) return [];
  const read: Array<readonly OpenCodeMessage[]> = [];
  const pages = messagePages(server, encodeSafePathSegment(conversationId, 'sessionId'), {
    atOnce: MESSAGES_AT_ONCE, directory: cwd, signalOf: () => withAnswerLimit(signal),
  });
  for await (const { messages } of pages) {
    const end = messages.findLastIndex(isEnd);
    read.push(messages.slice(end + 1));
    if (end >= 0) break;
  }
  return read.toReversed().flat();
}

export function readAddedV2({
  server, conversationId, sessionId, known, cwd, isKnown, knowsReplies, signal,
}: AddedQuestion): Promise<AddedMessages & { readonly newest?: Fields | undefined }> {
  const sort: Reading<Fields>['sort'] = (messages, open) => {
    const written: Array<Written<Fields>> = [];
    /** What follows can be the reply GoodVibes has shown. */
    let isUnsure = false;
    /** A message of GoodVibes stands between what follows and the last one of the user. */
    let isBehindOurs = false;
    let hasRest = false;
    for (const message of messages) {
      const id = String(message['id']);
      const last = written.at(-1);
      if (message['type'] === 'user') {
        const isOurs = isMarked(message, sessionId) || isMarked(record(message['payload']), sessionId);
        const isThere = isOurs || (isKnown(id) && !open.has(id));
        isUnsure = isThere && !(isOurs && knowsReplies);
        isBehindOurs = isThere;
        if (last && isThere) last.isPassed = true;
        if (!isThere && typedMessage(id, writtenInV2(message))) written.push({ question: message, replies: [], last: message });
      } else if (message['type'] !== 'assistant') {
        if (last && !isBehindOurs) last.last = message;
        // It can tell how a command ended that a reply before went on with.
        last?.replies.push(message);
      } else if (!isUnsure && !isKnown(id)) {
        // The other program can answer a message of GoodVibes as well, when that comes while it is at work.
        if (last) last.last = message;
        last?.replies.push(message);
        hasRest ||= !last;
      }
    }
    return { written, hasRest };
  };
  const left: LeftInStore = new Map();
  return readAdded<Fields>({
    after: async (place) => {
      const isEnd = (message: Fields): boolean => isBefore(place, message['id'], createdAt(message));
      const newest = await readNewestMessage(server, conversationId, signal);
      return !newest || isEnd(newest) ? [] : readV2MessagesAfter(server, conversationId, isEnd, signal);
    },
    one: (id) => readV2Message(server, conversationId, id, signal),
    about: (message) => message,
    sort,
    isAtWork: ({ last }) => isAtWorkV2(last),
    isStopped: ({ last }) => isStoppedV2(last),
    put: (said, message, planId) => putSecondMessage(said, message, cwd, planId, left),
  }, known);
}

/** Whether OpenCode 2 still has something to do after this message: it says so itself when it has not. */
function isAtWorkV2({ type, finish, time }: Fields): boolean {
  if (type === 'assistant') return record(time)['completed'] === undefined || finish === 'tool-calls';
  return type === 'user' || type === 'synthetic';
}

/** Each in the conversations of one of the generations; a version that has been both has the two. */
const NEWEST = {
  message: 'SELECT id, time_created AS created FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1',
  session_message: 'SELECT id, time_created AS created FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 1',
} as const;
const COMPLETED = {
  message: "SELECT data ->> '$.time.completed' AS completed FROM message WHERE id = ?",
  session_message: "SELECT data ->> '$.time.completed' AS completed FROM session_message WHERE id = ?",
} as const;

/** Whether the conversation has gone on since, looked up in OpenCode's own store; true when that cannot be read. */
export function hasGoneOn(store: string, conversationId: string, known: KnownPosition): boolean {
  let db: Database | undefined;
  try {
    db = new Database(store, { readonly: true });
    const there = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(({ name }) => name);
    const tables = (['message', 'session_message'] as const).filter((table) => there.includes(table));
    const newest = tables.flatMap((table) => db!.query<{ id: string; created: number }, [string]>(NEWEST[table]).all(conversationId));
    const isEnd = newest.some(({ id }) => id === known.lastId) || (newest.length > 0 && newest.every(({ id, created }) => isBefore(known, id, created)));
    if (!isEnd) return true;
    return (known.open?.marks ?? []).some((mark) => {
      const { last, end } = partsOfMark(mark);
      const stored = tables.flatMap((table) => db!.query<{ completed: number | null }, [string]>(COMPLETED[table]).all(last))[0];
      return !stored || endOf({ time: stored }) !== end;
    });
  } catch {
    return true;
  } finally {
    db?.close();
  }
}
