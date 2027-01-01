/**
 * What the stream of OpenCode 2 did not tell, because it was not open or had broken off. Its messages hold
 * all of it, and are read here as the events that would have told of them.
 */
import type { OpenCodeEvent } from './event-stream.ts';
import { openRequests, readAnswer, readList, type OpenRequests } from './missed-events.ts';
import { discardBody, encodeSafePathSegment, requestOpenCode, type OpenCodeServer } from './session-controls.ts';

type Fields = Readonly<Record<string, unknown>>;

/** Enough for a pause of a few seconds; the pages before are read when the pause was longer. */
const MESSAGES_PER_PAGE = 20;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const records = (value: unknown): readonly Fields[] => (Array.isArray(value) ? value.map(record) : []);

const inFolder = (directory: string): string => new URLSearchParams({ 'location[directory]': directory }).toString();
const sessionPath = (sessionId: string): string => `/api/session/${encodeSafePathSegment(sessionId, 'sessionId')}`;

/** What OpenCode waits for in this folder, in every session. */
export async function readOpenV2Requests(server: OpenCodeServer, directory: string, signal: AbortSignal): Promise<OpenRequests> {
  const [permissions, forms] = await Promise.all([
    readList(server, `/api/permission/request?${inFolder(directory)}`, signal),
    readList(server, `/api/form?${inFolder(directory)}`, signal),
  ]);
  return openRequests(
    permissions?.map((data) => ({ type: 'permission.asked', requestId: data['id'], data })),
    forms?.map((form) => ({ type: 'form.created', requestId: form['id'], data: { form } })),
  );
}

/** The commands that run in this folder. */
export function readRunningShells(server: OpenCodeServer, directory: string, signal: AbortSignal): Promise<readonly Fields[] | undefined> {
  return readList(server, `/api/shell?${inFolder(directory)}`, signal);
}

/** A command that runs or has ended; empty when the server has forgotten it. */
export async function readShell(server: OpenCodeServer, directory: string, id: string, signal: AbortSignal): Promise<Fields> {
  return record(record(await readAnswer(server, `/api/shell/${encodeSafePathSegment(id, 'shellId')}?${inFolder(directory)}`, signal))['data']);
}

/** Ends a command and lets the server forget it. */
export async function removeShell(server: OpenCodeServer, directory: string, id: string, signal: AbortSignal): Promise<void> {
  const response = await requestOpenCode(server, 'DELETE', `/api/shell/${encodeSafePathSegment(id, 'shellId')}?${inFolder(directory)}`, { signal });
  await discardBody(response);
  // It can have ended and been removed meanwhile.
  if (!response.ok && response.status !== 404) throw new Error(`OpenCode did not end its command (${response.status}).`);
}

/** A part of what a command wrote, and how many bytes all of it has. */
export interface ShellOutput {
  readonly text: string;
  readonly size: number;
}

export async function readShellOutput(
  server: OpenCodeServer,
  directory: string,
  id: string,
  { from, bytes }: { readonly from: number; readonly bytes: number },
  signal: AbortSignal,
): Promise<ShellOutput | undefined> {
  const path = `/api/shell/${encodeSafePathSegment(id, 'shellId')}/output?${inFolder(directory)}&cursor=${from}&limit=${bytes}`;
  const { output, size } = record(record(await readAnswer(server, path, signal))['data']);
  return typeof output === 'string' ? { text: output, size: typeof size === 'number' ? size : 0 } : undefined;
}

/** What OpenCode took for this conversation and has not put before the model yet. */
export async function readInbox(server: OpenCodeServer, sessionId: string, signal: AbortSignal): Promise<readonly OpenCodeEvent[]> {
  const items = await readList(server, `${sessionPath(sessionId)}/inbox`, signal) ?? [];
  return items.map((item) => ({ type: 'session.inbox.enqueued', data: { inboxID: item['id'], item } }));
}

/** The newest first; none when the server no longer has the conversation. */
export async function readNewestMessages(server: OpenCodeServer, sessionId: string, limit: number, signal: AbortSignal): Promise<readonly Fields[]> {
  return await readList(server, `${sessionPath(sessionId)}/message?order=desc&limit=${limit}`, signal) ?? [];
}

export async function readNewestMessage(server: OpenCodeServer, sessionId: string, signal: AbortSignal): Promise<Fields | undefined> {
  return (await readNewestMessages(server, sessionId, 1, signal))[0];
}

/** Undefined when the server no longer has it. */
export async function readV2Message(server: OpenCodeServer, sessionId: string, id: string, signal: AbortSignal): Promise<Fields | undefined> {
  const { data } = record(await readAnswer(server, `${sessionPath(sessionId)}/message/${encodeSafePathSegment(id, 'messageId')}`, signal));
  return data === undefined ? undefined : record(data);
}

/** All messages by pages, the newest first; undefined for a page the server does not give, which is the last then. */
async function* newestMessages(server: OpenCodeServer, sessionId: string, signal: AbortSignal): AsyncGenerator<readonly Fields[] | undefined> {
  for (let page = 'order=desc'; ;) {
    const answer = await readAnswer(server, `${sessionPath(sessionId)}/message?limit=${MESSAGES_PER_PAGE}&${page}`, signal);
    const messages = answer === undefined ? undefined : records(record(answer)['data']);
    yield messages;
    const { next } = record(record(answer)['cursor']);
    if (!messages?.length || typeof next !== 'string') return;
    page = new URLSearchParams({ cursor: next }).toString();
  }
}

/** The messages from the one with this id on, the oldest first; all without an id, none when it is not there. */
export async function readV2MessagesFrom(
  server: OpenCodeServer,
  sessionId: string,
  from: string | undefined,
  signal: AbortSignal,
): Promise<readonly Fields[]> {
  const found: Fields[] = [];
  for await (const page of newestMessages(server, sessionId, signal)) {
    const messages = page ?? [];
    const at = from === undefined ? -1 : messages.findIndex(({ id }) => id === from);
    found.push(...(at < 0 ? messages : messages.slice(0, at + 1)));
    if (at >= 0) return found.reverse();
  }
  return from === undefined ? found.reverse() : [];
}

/** The messages after the newest one `isEnd` picks, the oldest first; all when it picks none. */
export async function readV2MessagesAfter(
  server: OpenCodeServer,
  sessionId: string,
  isEnd: (message: Fields) => boolean,
  signal: AbortSignal,
): Promise<readonly Fields[]> {
  const found: Fields[] = [];
  for await (const messages of newestMessages(server, sessionId, signal)) {
    if (!messages) throw new Error('OpenCode did not give all messages of the conversation.');
    const end = messages.findIndex(isEnd);
    found.push(...(end < 0 ? messages : messages.slice(0, end)));
    if (end >= 0) break;
  }
  return found.reverse();
}

/** A message as the events that tell of it. A piece that is still being written has no text in it yet. */
export function eventsOfMessage(message: Fields): readonly OpenCodeEvent[] {
  const { id, type } = message;
  switch (type) {
    case 'user':
    case 'synthetic':
      return [{ type: 'session.inbox.delivered', data: { inboxID: id, item: message } }];
    case 'assistant':
      return eventsOfStep(message);
    case 'compaction':
      return eventsOfCompaction(message);
    case 'idle':
      return [{ id: String(id), type: `session.execution.${String(message['outcome'])}`, data: { error: message['error'] } }];
    default:
      return [];
  }
}

function eventsOfStep(message: Fields): readonly OpenCodeEvent[] {
  const { content, retry, finish, tokens, cost, error } = message;
  const about = { assistantMessageID: message['id'] };
  const ordinals = { text: 0, reasoning: 0 };
  const events: OpenCodeEvent[] = [{ type: 'session.step.started', data: about }];
  for (const part of records(content)) {
    const { type } = part;
    if (type === 'tool') {
      events.push(...eventsOfCall(part, about));
    } else if (type === 'text' || type === 'reasoning') {
      const ordinal = ordinals[type]++;
      if (part['text']) events.push({ type: `session.${type}.ended`, data: { ...about, ordinal, text: part['text'] } });
    }
  }
  if (record(message['time'])['completed'] !== undefined) {
    events.push({ type: finish === 'error' ? 'session.step.failed' : 'session.step.ended', data: { ...about, tokens, cost, error } });
  } else if (retry !== undefined) {
    events.push({ type: 'session.retry.scheduled', data: { ...record(retry), ...about } });
  }
  return events;
}

function eventsOfCall(part: Fields, about: Fields): readonly OpenCodeEvent[] {
  const { id, name } = part;
  const { status, input, content, metadata, error } = record(part['state']);
  const call = { ...about, id };
  const begun: OpenCodeEvent = { type: 'session.tool.input.started', data: { ...call, name } };
  if (status === 'streaming') return [begun];
  const called: OpenCodeEvent = { type: 'session.tool.called', data: { ...call, input } };
  if (status === 'completed') return [begun, called, { type: 'session.tool.success', data: { ...call, content, metadata } }];
  if (status === 'error') return [begun, called, { type: 'session.tool.failed', data: { ...call, error, content, metadata } }];
  return [begun, called];
}

function eventsOfCompaction(message: Fields): readonly OpenCodeEvent[] {
  const { id, reason, status, summary, tokens, cost, error } = message;
  // One the user asked for came as a message; one OpenCode began by itself has no name in its events.
  const about = { reason, ...(reason === 'manual' ? { inputID: id } : {}) };
  const events: OpenCodeEvent[] = reason === 'manual' ? [{ type: 'session.inbox.delivered', data: { inboxID: id, item: message } }] : [];
  events.push({ type: 'session.compaction.started', data: about });
  if (status === 'completed') events.push({ type: 'session.compaction.ended', data: { ...about, text: summary, tokens, cost } });
  if (status === 'failed') events.push({ type: 'session.compaction.failed', data: { ...about, error, tokens, cost } });
  return events;
}

/** What the end of a piece of text or thought is known by, from any event about the piece; undefined for other events. */
export function pieceKey({ type, data }: OpenCodeEvent): string | undefined {
  const kind = /^session\.(?:text|reasoning)\./u.exec(type)?.[0];
  return kind && eventKey({ type: `${kind}ended`, data });
}

/** What is the same in an event and in the message that holds what it told; undefined for one that says nothing for good. */
export function eventKey({ id, type, data }: OpenCodeEvent): string | undefined {
  const { assistantMessageID: message, inboxID, inputID, ordinal, text, error, cost } = data;
  switch (type) {
    case 'session.inbox.enqueued':
    case 'session.inbox.delivered':
      return `inbox ${String(inboxID)}`;
    case 'session.step.started':
    case 'session.step.ended':
    case 'session.step.failed':
      return `${type} ${String(message)}`;
    case 'session.text.ended':
    case 'session.reasoning.ended':
      return `${type} ${String(message)} ${String(ordinal)}`;
    case 'session.tool.input.started':
    case 'session.tool.called':
    case 'session.tool.success':
    case 'session.tool.failed':
      return `${type} ${String(message)} ${String(data['id'])}`;
    case 'session.compaction.ended':
      return `${type} ${String(text)}`;
    case 'session.compaction.failed':
      return `${type} ${String(inputID)} ${String(record(error)['message'])} ${String(cost)}`;
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.execution.interrupted':
      // The message about the end has the event's own id, in the form messages have.
      return id === undefined ? undefined : `end ${id.replace(/^evt_/u, 'msg_')}`;
    default:
      return undefined;
  }
}
