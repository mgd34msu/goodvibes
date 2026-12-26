/** What Claude Code has stored of its conversations, to go on with one that was cut off and to import others. */
import { existsSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { idsOfTurns, type AddedMessages, type KnownPosition, type StoredConversation, type StoredConversations } from '@goodvibes/driver-core';
import { endThread, rest, startThread } from '@goodvibes/sandbox';
import { asPlainRecord, plainRecords } from './approval-guard.ts';
import type { HistoryAnswer, HistoryQuestions } from './history-worker-entry.ts';
import type { ClaudeAdditionsQuestion } from './stored-conversation.ts';

export interface ClaudeStoredMessage {
  readonly type: string;
  readonly uuid: string;
  readonly isQueuedCommand: boolean;
  readonly model: unknown;
  readonly content: unknown;
  /** When it was written; 0 when it does not say. */
  readonly at: number;
}

const BUNDLED_WORKER = '/$bunfs/root/packages/driver-claude-code/src/history-worker-entry.js';

function workerFile(): string | URL {
  return import.meta.url.includes('/$bunfs/') && existsSync(BUNDLED_WORKER)
    ? BUNDLED_WORKER
    : new URL('./history-worker-entry.ts', import.meta.url);
}

function storedMessage(value: unknown): ClaudeStoredMessage | undefined {
  const entry = asPlainRecord(value);
  const message = asPlainRecord(entry?.['message']);
  if (!entry || !message || typeof entry['type'] !== 'string' || typeof entry['uuid'] !== 'string') return undefined;
  return {
    type: entry['type'],
    uuid: entry['uuid'],
    isQueuedCommand: entry['isQueuedCommand'] === true,
    model: message['model'],
    content: message['content'],
    at: Date.parse(String(entry['timestamp'])) || 0,
  };
}

/** Asks the thread, which was made to answer each kind of request in the form that belongs to it. */
function askWorker<K extends keyof HistoryQuestions>(
  kind: K,
  request: HistoryQuestions[K]['ask'],
  env: Readonly<Record<string, string>>,
  onPart?: (messages: StoredConversation['messages']) => void,
): Promise<HistoryQuestions[K]['answer']> {
  const worker = startThread(workerFile(), { env: { ...env } });
  return new Promise<HistoryQuestions[K]['answer']>((resolve, reject) => {
    const fail = (why = ''): void => reject(new Error(why || 'Claude Code\'s stored conversations could not be read'));
    worker.onmessage = ({ data }: MessageEvent<HistoryAnswer>) => {
      if ('part' in data) {
        onPart?.(data.part);
        void rest().then(() => worker.postMessage('next'));
      } else if ('error' in data) {
        fail(data.error);
      } else {
        resolve(data.answer as HistoryQuestions[K]['answer']);
      }
    };
    worker.onerror = (event) => fail(event.message);
    worker.addEventListener('close', () => fail());
    worker.postMessage({ kind, ...request });
  }).finally(() => { void endThread(worker); });
}

export async function readClaudeHistory(
  request: HistoryQuestions['messages']['ask'],
  env: Readonly<Record<string, string>>,
): Promise<readonly ClaudeStoredMessage[]> {
  const messages = await askWorker('messages', request, env);
  return messages.flatMap((entry) => storedMessage(entry) ?? []);
}

/** The conversations below the folder `env` names. Claude Code itself is not started for them. */
export function claudeStoredConversations(env: Readonly<Record<string, string>>): StoredConversations {
  return {
    list: ({ cwd, cursor, limit }) => askWorker('list', { cwd, offset: Number(cursor ?? 0) || 0, limit }, env),
    read: ({ id, cwd }) => withMessages('conversation', { sessionId: id, cwd }, env),
    readAdded: ({ cwd, left: { sessionId, turns }, known }) => readClaudeAdditions({ sessionId, cwd, known, ours: [...idsOfTurns(turns)] }, env),
    close: async () => {},
  };
}

export const readClaudeAdditions = (question: ClaudeAdditionsQuestion, env: Readonly<Record<string, string>>): Promise<AddedMessages> =>
  withMessages('added', question, env);

async function withMessages<K extends 'conversation' | 'added'>(
  kind: K,
  request: HistoryQuestions[K]['ask'],
  env: Readonly<Record<string, string>>,
): Promise<HistoryQuestions[K]['answer'] & Pick<StoredConversation, 'messages'>> {
  const messages: StoredConversation['messages'][number][] = [];
  const about = await askWorker(kind, request, env, (part) => { messages.push(...part); });
  return { ...about, messages };
}

/** What Claude Code writes behind a stopped reply: a mark, and before a tool's mark the refusal of that tool. */
type StopTrace = 'mark' | 'toolMark' | 'refusal';

const STOP_MARKS: ReadonlyMap<unknown, StopTrace> = new Map([
  ['[Request interrupted by user]', 'mark'],
  ['[Request interrupted by user for tool use]', 'toolMark'],
]);
const TOOL_REFUSAL = "The user doesn't want to proceed with this tool use.";

function traceIn(block: Record<string, unknown>): StopTrace | undefined {
  if (block['type'] === 'text') return STOP_MARKS.get(block['text']);
  const { type, is_error: isError, content } = block;
  const isRefusal = type === 'tool_result' && isError === true && typeof content === 'string' && content.startsWith(TOOL_REFUSAL);
  return isRefusal ? 'refusal' : undefined;
}

/** The kind of trace a message is; undefined when anything in it was really said. */
function stopTrace({ type, content }: ClaudeStoredMessage): StopTrace | undefined {
  if (type !== 'user') return undefined;
  if (typeof content === 'string') return STOP_MARKS.get(content);
  const kinds = new Set(plainRecords(content).map(traceIn));
  if (kinds.has(undefined) || (kinds.has('refusal') && kinds.size > 1)) return undefined;
  return kinds.has('toolMark') ? 'toolMark' : [...kinds][0];
}

/** The messages up to the last one that is no trace of a stop. */
function beforeStop(messages: readonly ClaudeStoredMessage[]): readonly ClaudeStoredMessage[] {
  let wasToolStopped = false;
  const last = messages.findLastIndex((message) => {
    const trace = stopTrace(message);
    if (trace === 'toolMark') wasToolStopped = true;
    // A refusal without that mark behind it was the user's own no.
    return trace === undefined || (trace === 'refusal' && !wasToolStopped);
  });
  return messages.slice(0, last + 1);
}

export interface ClaudeResumePoint {
  /** Go on from this message instead of the last one. */
  readonly at?: string | undefined;
  /** The last request failed. Claude Code would send it again by itself, besides the message that goes on. */
  readonly endsOnFailedRequest: boolean;
}

/** Where to go on with a reply that was cut off; `headId` is the message a rewound conversation ends with. */
export function claudeResumePoint(messages: readonly ClaudeStoredMessage[], headId: string | undefined): ClaudeResumePoint {
  const kept = headId === undefined ? messages : messages.slice(0, messages.findIndex(({ uuid }) => uuid === headId) + 1);
  const newest = kept.at(-1);
  const said = beforeStop(kept);
  // Claude Code finds no way back to a message it was given while it replied: it stores those differently.
  const goOnFrom = said.length < kept.length ? said.findLast(({ isQueuedCommand }) => !isQueuedCommand) : undefined;
  return {
    at: goOnFrom?.uuid ?? headId,
    endsOnFailedRequest: newest?.type === 'assistant' && newest.model === '<synthetic>',
  };
}

const NEW_LINE = 10;
const FIRST_READ_BYTES = 64 * 1024;
/** A picture in a stored conversation can be many megabytes. */
const MOST_READ_BYTES = 8 * 1024 * 1024;

/** The complete lines of a file, the last one first. */
async function* linesFromEnd(file: FileHandle): AsyncGenerator<string> {
  const { size } = await file.stat();
  /** What is read of a line whose beginning is further up. */
  let piece: Buffer = Buffer.alloc(0);
  // Claude Code may just be writing what stands behind the last line break.
  let isComplete = false;
  for (let start = size, step = FIRST_READ_BYTES; start > 0; step = Math.min(step * 2, MOST_READ_BYTES)) {
    const length = Math.min(step, start);
    start -= length;
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, start);
    piece = Buffer.concat([buffer.subarray(0, bytesRead), piece]);
    for (let cut = piece.lastIndexOf(NEW_LINE); cut >= 0; cut = piece.lastIndexOf(NEW_LINE)) {
      if (isComplete) yield piece.toString('utf8', cut + 1);
      isComplete = true;
      piece = piece.subarray(0, cut);
    }
  }
  if (isComplete) yield piece.toString('utf8');
}

/** Entries that are not part of what was said: a helper's work, Claude Code's own notes and its summaries. */
const ASIDES = ['isSidechain', 'isMeta', 'isCompactSummary'];

/** The message in a line of the stored conversation, if the user or Claude wrote it. */
function messageIn(line: string): { readonly message: ClaudeStoredMessage; readonly isAside: boolean } | undefined {
  let entry: Record<string, unknown> | null;
  try {
    entry = asPlainRecord(JSON.parse(line));
  } catch {
    return undefined;
  }
  const message = storedMessage(entry);
  const writers = typeof message?.content === 'string' ? ['user'] : Array.isArray(message?.content) ? ['user', 'assistant'] : [];
  if (!message || !writers.includes(message.type)) return undefined;
  return { message, isAside: ASIDES.some((name) => entry?.[name] === true) };
}

/** Whether there is anything behind the place up to which GoodVibes has the conversation. `alsoKnown`: messages it has seen besides. */
export const hasGoneOn = (transcript: string, { lastId, at }: KnownPosition, alsoKnown?: ReadonlySet<string>): Promise<boolean> =>
  hasUnseenMessages(transcript, (message) => (
    message.uuid === lastId || alsoKnown?.has(message.uuid) === true || (lastId === undefined && message.at <= at)
  ));

/** Whether the conversation went on in another program after the newest of the messages this one knows, which `isKnown` is asked for. */
export async function hasUnseenMessages(transcript: string, isKnown: (message: ClaudeStoredMessage) => boolean): Promise<boolean> {
  const newer: ClaudeStoredMessage[] = [];
  const file = await open(transcript, 'r');
  try {
    for await (const line of linesFromEnd(file)) {
      const found = messageIn(line);
      if (!found) continue;
      if (isKnown(found.message)) return beforeStop(newer.toReversed()).length > 0;
      if (!found.isAside) newer.push(found.message);
    }
    return false;
  } finally {
    await file.close();
  }
}
