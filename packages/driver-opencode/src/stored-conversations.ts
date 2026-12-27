/** The conversations OpenCode has stored, asked of one server that runs for that alone. */
import { titleFrom, type ProgramConversation } from '@goodvibes/contracts';
import {
  CannotListConversationsError,
  describeTaskList,
  readTaskList,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import { leftBy, reportedEnd } from './left-calls.ts';
import {
  getFromOpenCode,
  messagePages,
  PagedMessages,
  positionOf,
  type GetOptions,
  type OpenCodeAnswer,
  type OpenCodeMessage,
} from './message-pages.ts';
import { writtenIn, writtenInV2 } from './own-messages.ts';
import { encodeSafePathSegment, type OpenCodeGeneration, type OpenCodeServer } from './session-controls.ts';
import { withoutPlace } from './session-servers.ts';
import { finishedCall, openCodeToolOutput } from './tool-display.ts';
import { callLabel, callResult, errorText, reasonOf } from './v2.ts';

type Fields = Readonly<Record<string, unknown>>;
type ListOptions = Parameters<StoredConversations['list']>[0];
type Picked = Parameters<StoredConversations['read']>[0];

const MAX_LIST_BYTES = 32 * 1024 * 1024;
/** OpenCode 1 gives a conversation from its end. So much of it is held until its beginning is there. */
const MAX_HELD_BYTES = 256 * 1024 * 1024;
const SORTED_AT_ONCE = 1_000;
/** What a conversation is called before it has a title, by OpenCode and by GoodVibes. */
const NO_TITLE = /^(?:(?:New|Child) session - \d{4}-|GoodVibes [0-9a-f]{8}-[0-9a-f-]{27}$)/;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const words = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);
const time = (value: unknown): number | undefined => (typeof value === 'number' && value > 0 ? value : undefined);
const titleOf = (session: Fields): string => {
  const title = words(session['title'])?.trim() ?? '';
  return NO_TITLE.test(title) ? '' : titleFrom(title);
};

export interface RunningOpenCode {
  readonly server: OpenCodeServer;
  readonly generation: OpenCodeGeneration;
  readonly hasEnded: () => boolean;
  readonly close: () => Promise<void>;
}

export function openCodeConversations({ server, generation, hasEnded, close }: RunningOpenCode): StoredConversations {
  const kept = generation === 'v2' ? new SecondGeneration(server) : new FirstGeneration(server);
  return {
    list: (options) => kept.list(options),
    read: (conversation) => kept.read(conversation),
    isOver: hasEnded,
    close,
  };
}

const getList = (server: OpenCodeServer, path: string, query: GetOptions['query']): Promise<OpenCodeAnswer | undefined> =>
  getFromOpenCode(server, path, { query, maxBytes: MAX_LIST_BYTES });

/** Nothing for a helper's conversation. */
function listed(session: Fields, cwd: string | undefined): ProgramConversation | undefined {
  const id = words(session['id']);
  const times = record(session['time']);
  if (!id || !cwd || words(session['parentID']) || time(times['archived'])) return undefined;
  const lastUsedAt = time(times['updated']) ?? time(times['created']);
  return { id, title: titleOf(session), cwd, ...(lastUsedAt === undefined ? {} : { lastUsedAt }) };
}

const modelName = (providerId: unknown, modelId: unknown): string | undefined =>
  words(providerId) && words(modelId) ? `${String(providerId)}/${String(modelId)}` : undefined;

class FirstGeneration {
  constructor(private readonly server: OpenCodeServer) {}

  async list({ cwd, cursor, limit }: ListOptions): Promise<StoredConversationPage> {
    const wanted = { directory: cwd, roots: 'true', limit };
    const page = await getList(this.server, '/experimental/session', { ...wanted, cursor });
    if (!page && !cwd) {
      throw new CannotListConversationsError('This version of OpenCode lists its conversations only for one project. A newer one lists all.');
    }
    const answer = page ?? await getList(this.server, '/session', { directory: cwd, roots: 'true' });
    if (!answer) throw new CannotListConversationsError('This version of OpenCode does not list its conversations. A newer one does.');
    const next = answer.headers.get('x-next-cursor') ?? undefined;
    return {
      conversations: list(answer.body).flatMap((entry) => {
        const session = record(entry);
        const folder = words(session['directory']);
        return cwd && folder !== cwd ? [] : listed(session, folder) ?? [];
      }),
      ...(next ? { cursor: next } : {}),
    };
  }

  async read({ id, cwd }: Picked): Promise<StoredConversation> {
    const found = await getList(this.server, `/session/${encodeSafePathSegment(id, 'sessionId')}`, { directory: cwd });
    if (!found) throw new Error('OpenCode no longer has this conversation.');
    const about = record(found.body);
    const folder = words(about['directory']) ?? cwd;
    const pages: Array<readonly OpenCodeMessage[]> = [];
    let held = 0;
    let leftOut = 0;
    for await (const { messages, bytes } of messagePages(this.server, encodeSafePathSegment(id, 'sessionId'), { directory: cwd })) {
      held += bytes;
      if (held <= MAX_HELD_BYTES || pages.length === 0) pages.push(messages);
      else leftOut += messages.filter(({ info }) => info['role'] === 'user').length * 2;
    }
    const said = new StoredMessages();
    said.leaveOut(leftOut);
    let plan = 0;
    const left: LeftInStore = new Map();
    const pace = new Pace();
    for (const page of pages.toReversed()) {
      for (const { info, parts } of page) {
        if (info['role'] === 'user') plan += 1;
        putMessage(said, info, parts, folder, `plan-${plan}`, left);
        if (pace.isDue()) await pace.rest();
      }
    }
    const newest = pages[0]?.at(-1)?.info;
    return said.finish({ title: titleOf(about), cwd: folder, end: newest && positionOf(newest) });
  }
}

/** The calls so far whose command or helper went on after them, by OpenCode's id of that. */
export type LeftInStore = Map<string, string>;

/** Such a call in what OpenCode has stored. Unless it was at work then, the conversation says further on how it ended. */
function putLeft(said: StoredMessages, left: LeftInStore, callId: string, nativeId: string, at: number | undefined): void {
  said.result(callId, { status: 'done', detail: 'Went on in the background' }, at);
  left.set(nativeId, callId);
}

function putEnd(said: StoredMessages, left: LeftInStore, message: Fields, at: number | undefined): void {
  const end = reportedEnd(message);
  const callId = end && left.get(end.nativeId);
  if (!end || callId === undefined) return;
  said.result(callId, end.outcome, at);
  left.delete(end.nativeId);
}

export function putMessage(said: StoredMessages, info: Fields, parts: readonly Fields[], cwd: string, planId: string, left: LeftInStore): void {
  const times = record(info['time']);
  const createdAt = time(times['created']);
  if (info['role'] === 'user') {
    for (const part of parts) putEnd(said, left, part, createdAt);
    putUser(said, String(info['id']), writtenIn(parts), createdAt);
    return;
  }
  // A summary only shortens the conversation for the model.
  if (info['role'] !== 'assistant' || info['summary'] === true) return;
  said.use(modelName(info['providerID'], info['modelID']));
  let isFirst = true;
  for (const part of parts) {
    // A reply begins with its message, and what it says is there when it is said to the end.
    const at = isFirst ? createdAt : time(record(part['time'])['end']) ?? time(record(part['time'])['start']) ?? createdAt;
    isFirst &&= part['type'] === 'step-start';
    if (part['type'] === 'text' && part['synthetic'] !== true) said.text(String(part['text'] ?? ''), at);
    else if (part['type'] === 'reasoning') said.thinking(String(part['text'] ?? ''), at);
    else if (part['type'] === 'tool') putCall(said, part, cwd, planId, createdAt, left);
  }
  const error = record(info['error']);
  if (error['name'] === 'MessageAbortedError') said.stopped();
  else if (words(error['name'])) said.failed(words(record(error['data'])['message']) ?? String(error['name']), time(times['completed']));
}

function putCall(said: StoredMessages, part: Fields, cwd: string, planId: string, createdAt: number | undefined, left: LeftInStore): void {
  const state = record(part['state']);
  const { status } = state;
  const input = record(state['input']);
  const tool = withoutPlace(words(part['tool']) ?? 'tool');
  const startedAt = time(record(state['time'])['start']) ?? createdAt;
  const endedAt = time(record(state['time'])['end']);
  if (tool === 'todowrite') {
    putPlan(said, planId, status === 'completed' ? input['todos'] : undefined, startedAt);
    return;
  }
  const callId = String(part['id']);
  said.call({ callId, toolName: tool, label: words(state['title']) ?? callLabel(tool === 'bash' ? 'shell' : tool, { ...input, path: input['filePath'] ?? input['path'] }) }, startedAt);
  const nativeId = status === 'completed' && tool === 'task' ? leftBy(state['metadata']) : undefined;
  if (nativeId !== undefined) putLeft(said, left, callId, nativeId, endedAt);
  else if (status === 'completed') {
    const text = words(state['output']);
    said.result(callId, { ...finishedCall(state['metadata'], text), output: openCodeToolOutput(tool, state, text, cwd) }, endedAt);
  } else if (status === 'error') {
    const why = words(state['error']) ?? 'no reason given';
    said.result(callId, { status: 'error', detail: why, error: why, output: { kind: 'text', text: why } }, endedAt);
  }
}

function putPlan(said: StoredMessages, callId: string, steps: unknown, at: number | undefined): void {
  const shown = describeTaskList(readTaskList(steps) ?? []);
  if (!shown) return;
  said.call({ callId, ...shown.call }, at);
  said.result(callId, { status: 'done', ...shown.result }, undefined);
}

function putUser(said: StoredMessages, id: string, { text, files }: ReturnType<typeof writtenIn>, createdAt: number | undefined): void {
  const attached = files.map(({ name, mimeType, dataBase64 }) => storedAttachment(crypto.randomUUID(), name, mimeType, dataBase64));
  said.user(text, createdAt, attached, id);
}

class SecondGeneration {
  private sorted: { readonly cwd: string | undefined; readonly rows: readonly ProgramConversation[] } | undefined;

  constructor(private readonly server: OpenCodeServer) {}

  /** OpenCode 2 sorts by when a conversation began, so its rows are read first and sorted here. */
  async list({ cwd, cursor, limit }: ListOptions): Promise<StoredConversationPage> {
    if (!cursor || !this.sorted || this.sorted.cwd !== cwd) this.sorted = { cwd, rows: await this.rows(cwd) };
    const from = Number(cursor ?? 0) || 0;
    const { rows } = this.sorted;
    return {
      conversations: rows.slice(from, from + limit),
      ...(from + limit < rows.length ? { cursor: String(from + limit) } : {}),
    };
  }

  async read({ id, cwd }: Picked): Promise<StoredConversation> {
    const path = `/api/session/${encodeSafePathSegment(id, 'sessionId')}`;
    const found = await getList(this.server, path, {});
    if (!found) throw new Error('OpenCode no longer has this conversation.');
    const about = record(record(found.body)['data']);
    const folder = words(record(about['location'])['directory']) ?? cwd;
    const said = new StoredMessages();
    let plan = 0;
    const left: LeftInStore = new Map();
    let cursor: string | undefined;
    let newest: Fields | undefined;
    const pace = new Pace();
    const paged = new PagedMessages(this.server, `${path}/message`);
    do {
      const { answer } = await paged.page(cursor ? { cursor } : { order: 'asc' });
      const messages = list(record(answer?.body)['data']).map(record);
      newest = messages.at(-1) ?? newest;
      for (const message of messages) {
        if (message['type'] === 'user') plan += 1;
        putSecondMessage(said, message, folder, `plan-${plan}`, left);
        if (pace.isDue()) await pace.rest();
      }
      const next = messages.length > 0 ? words(record(record(answer?.body)['cursor'])['next']) : undefined;
      cursor = next === cursor ? undefined : next;
    } while (cursor);
    return said.finish({ title: titleOf(about), cwd: folder, end: newest && positionOf(newest) });
  }

  private async rows(cwd: string | undefined): Promise<readonly ProgramConversation[]> {
    const rows: ProgramConversation[] = [];
    let cursor: string | undefined;
    while (true) {
      const answer = await getList(
        this.server,
        '/api/session',
        { limit: SORTED_AT_ONCE, ...(cursor ? { cursor } : { directory: cwd, order: 'desc' }) },
      );
      if (!answer) throw new CannotListConversationsError('This version of OpenCode does not list its conversations.');
      const sessions = list(record(answer.body)['data']).map(record);
      rows.push(...sessions.flatMap((session) => {
        const folder = words(record(session['location'])['directory']);
        return cwd && folder !== cwd ? [] : listed(session, folder) ?? [];
      }));
      const next = words(record(record(answer.body)['cursor'])['next']);
      if (!next || next === cursor || sessions.length === 0) break;
      cursor = next;
    }
    return rows.toSorted((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  }
}

export function putSecondMessage(said: StoredMessages, message: Fields, cwd: string, planId: string, left: LeftInStore): void {
  const times = record(message['time']);
  const createdAt = time(times['created']);
  if (message['type'] === 'user') {
    putUser(said, String(message['id']), writtenInV2(message), createdAt);
    return;
  }
  if (message['type'] === 'synthetic') putEnd(said, left, message, createdAt);
  // The rest is OpenCode's own: reminders, changes of the model or agent, summaries.
  if (message['type'] !== 'assistant') return;
  const model = record(message['model']);
  said.use(modelName(model['providerID'], model['id']));
  for (const part of list(message['content']).map(record)) {
    const partTimes = record(part['time']);
    if (part['type'] === 'text') said.text(String(part['text'] ?? ''), time(partTimes['completed']) ?? createdAt);
    else if (part['type'] === 'reasoning') said.thinking(String(part['text'] ?? ''), time(partTimes['completed']) ?? createdAt);
    else if (part['type'] === 'tool') putSecondCall(said, part, cwd, planId, String(message['id']), createdAt, left);
  }
  if (isStoppedV2(message)) said.stopped();
  else if (message['error'] !== undefined && !isAborted(message)) said.failed(reasonOf(message['error']), time(times['completed']));
}

const isAborted = ({ error, finish }: Fields): boolean => finish === 'aborted' || /abort|interrupt/i.test(String(record(error)['type']));

/** The mark stays on an answer that went on afterwards and came to its end. */
export const isStoppedV2 = (message: Fields): boolean => isAborted(message) && message['finish'] !== 'stop';

function putSecondCall(
  said: StoredMessages,
  part: Fields,
  cwd: string,
  planId: string,
  messageId: string,
  createdAt: number | undefined,
  left: LeftInStore,
): void {
  const state = record(part['state']);
  const input = record(state['input']);
  const name = withoutPlace(words(part['name']) ?? 'tool');
  const times = record(part['time']);
  const startedAt = time(times['ran']) ?? time(times['created']) ?? createdAt;
  if (name === 'todowrite') {
    putPlan(said, planId, state['status'] === 'completed' ? input['todos'] : undefined, startedAt);
    return;
  }
  const callId = `${messageId}:${String(part['id'])}`;
  const endedAt = time(times['completed']);
  said.call({ callId, toolName: name, label: callLabel(name, input) }, startedAt);
  const nativeId = state['status'] === 'completed' ? leftBy(state['metadata']) : undefined;
  if (nativeId !== undefined) putLeft(said, left, callId, nativeId, endedAt);
  else if (state['status'] === 'completed') {
    said.result(callId, callResult(name, input, state['content'], state['metadata'] ?? state['structured'], cwd), endedAt);
  } else if (state['status'] === 'error') {
    const why = errorText(state['error']);
    said.result(callId, { status: 'error', detail: why, error: why, output: { kind: 'text', text: why } }, endedAt);
  }
}
