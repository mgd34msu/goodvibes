/** The conversations OpenCode has stored, asked of one server that runs for that alone. */
import { titleFrom, type AttachmentRecord, type ProgramConversation } from '@goodvibes/contracts';
import {
  CannotListConversationsError,
  describeTaskList,
  isLongJson,
  parseLongJson,
  readDataUrl,
  readTaskList,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { Pace, readBoundedTextStrict } from '@goodvibes/sandbox';
import {
  discardBody,
  encodeSafePathSegment,
  refusalOf,
  requestOpenCode,
  type OpenCodeGeneration,
  type OpenCodeServer,
} from './session-controls.ts';
import { withoutPlace } from './session-servers.ts';
import { openCodeToolOutput } from './tool-display.ts';
import { callLabel, callResult, errorText } from './v2.ts';

type Fields = Readonly<Record<string, unknown>>;
type ListOptions = Parameters<StoredConversations['list']>[0];
type Picked = Parameters<StoredConversations['read']>[0];

const LIST_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 90_000;
const MAX_LIST_BYTES = 32 * 1024 * 1024;
const MAX_MESSAGES_BYTES = 256 * 1024 * 1024;
const MESSAGES_AT_ONCE = 100;
/** OpenCode 1 gives a conversation from its end. So much of it is held until its beginning is there. */
const MAX_HELD_BYTES = 256 * 1024 * 1024;
const SORTED_AT_ONCE = 1_000;
const MAX_SORTED_PAGES = 20;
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

interface Answer {
  readonly body: unknown;
  readonly headers: Headers;
  readonly bytes: number;
}

/** Undefined when the server has nothing at this address; OpenCode 1 answers there with its web page. */
async function get(
  server: OpenCodeServer,
  path: string,
  query: Readonly<Record<string, string | number | undefined>>,
  limits: { readonly timeoutMs: number; readonly maxBytes: number },
): Promise<Answer | undefined> {
  const asked = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) if (value !== undefined) asked.set(name, String(value));
  const response = await requestOpenCode(server, 'GET', `${path}?${asked.toString()}`, { signal: AbortSignal.timeout(limits.timeoutMs) });
  if (response.status === 404 || (response.ok && !response.headers.get('content-type')?.includes('json'))) {
    await discardBody(response);
    return undefined;
  }
  if (!response.ok) throw new Error(await refusalOf(response));
  const text = await readBoundedTextStrict(response, limits.maxBytes, 'OpenCode conversations');
  return { body: isLongJson(text) ? await parseLongJson(text) : JSON.parse(text), headers: response.headers, bytes: text.length };
}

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
    const limits = { timeoutMs: LIST_TIMEOUT_MS, maxBytes: MAX_LIST_BYTES };
    const wanted = { directory: cwd, roots: 'true', limit };
    const page = await get(this.server, '/experimental/session', { ...wanted, cursor }, limits);
    if (!page && !cwd) {
      throw new CannotListConversationsError('This version of OpenCode lists its conversations only for one project. A newer one lists all.');
    }
    const answer = page ?? await get(this.server, '/session', { directory: cwd, roots: 'true' }, limits);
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
    const path = `/session/${encodeSafePathSegment(id, 'sessionId')}`;
    const found = await get(this.server, path, { directory: cwd }, { timeoutMs: LIST_TIMEOUT_MS, maxBytes: MAX_LIST_BYTES });
    if (!found) throw new Error('OpenCode no longer has this conversation.');
    const about = record(found.body);
    const folder = words(about['directory']) ?? cwd;
    const { pages, leftOut } = await this.messages(`${path}/message`, cwd);
    const said = new StoredMessages();
    said.leaveOut(leftOut);
    let plan = 0;
    const pace = new Pace();
    for (const page of pages.toReversed()) {
      for (const entry of page) {
        const { info, parts } = record(entry);
        if (record(info)['role'] === 'user') plan += 1;
        putMessage(said, record(info), list(parts).map(record), folder, `plan-${plan}`);
        if (pace.isDue()) await pace.rest();
      }
    }
    return said.finish({ title: titleOf(about), cwd: folder });
  }

  /** The newest page first; within a page the oldest message first. */
  private async messages(path: string, directory: string): Promise<{ readonly pages: ReadonlyArray<readonly unknown[]>; readonly leftOut: number }> {
    const limits = { timeoutMs: READ_TIMEOUT_MS, maxBytes: MAX_MESSAGES_BYTES };
    const pages: Array<readonly unknown[]> = [];
    let held = 0;
    let leftOut = 0;
    let before: string | undefined;
    do {
      let answer = await get(this.server, path, { directory, limit: MESSAGES_AT_ONCE, before }, limits);
      const next = answer?.headers.get('x-next-cursor') ?? undefined;
      if (!before && !next && list(answer?.body).length >= MESSAGES_AT_ONCE) {
        // An older OpenCode gives no pages and does not say that it left something out.
        answer = await get(this.server, path, { directory }, limits);
      }
      held += answer?.bytes ?? 0;
      const page = list(answer?.body);
      if (held <= MAX_HELD_BYTES || pages.length === 0) pages.push(page);
      else leftOut += page.filter((entry) => record(record(entry)['info'])['role'] === 'user').length * 2;
      before = next === before ? undefined : next;
    } while (before);
    return { pages, leftOut };
  }
}

function putMessage(said: StoredMessages, info: Fields, parts: readonly Fields[], cwd: string, planId: string): void {
  const times = record(info['time']);
  const createdAt = time(times['created']);
  if (info['role'] === 'user') {
    // What OpenCode added itself, such as the content of a named file, is marked.
    const own = parts.flatMap((part) => {
      if (part['type'] === 'subtask') return words(part['command']) ? `/${String(part['command'])}` : words(part['prompt']) ?? [];
      return part['type'] === 'text' && part['synthetic'] !== true && part['ignored'] !== true ? words(part['text']) ?? [] : [];
    });
    said.user(own.join('\n'), createdAt, parts.flatMap((part) =>
      (part['type'] === 'file' ? attachment(part['id'], part['filename'], part['url']) ?? [] : [])));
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
    else if (part['type'] === 'tool') putCall(said, part, cwd, planId, createdAt);
  }
  const error = record(info['error']);
  if (error['name'] === 'MessageAbortedError') said.stopped();
  else if (words(error['name'])) said.failed(words(record(error['data'])['message']) ?? String(error['name']), time(times['completed']));
}

function putCall(said: StoredMessages, part: Fields, cwd: string, planId: string, createdAt: number | undefined): void {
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
  if (status === 'completed') {
    const text = words(state['output']);
    said.result(callId, { status: 'done', detail: text, output: openCodeToolOutput(tool, state, text, cwd) }, endedAt);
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

function attachment(id: unknown, name: unknown, url: unknown): AttachmentRecord | undefined {
  const read = readDataUrl(String(url ?? ''));
  return read && storedAttachment(words(id) ?? crypto.randomUUID(), words(name) ?? 'file', read.mimeType, read.dataBase64);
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
    const found = await get(this.server, path, {}, { timeoutMs: LIST_TIMEOUT_MS, maxBytes: MAX_LIST_BYTES });
    if (!found) throw new Error('OpenCode no longer has this conversation.');
    const about = record(record(found.body)['data']);
    const folder = words(record(about['location'])['directory']) ?? cwd;
    const said = new StoredMessages();
    let plan = 0;
    let cursor: string | undefined;
    const pace = new Pace();
    do {
      const answer = await get(
        this.server,
        `${path}/message`,
        { limit: MESSAGES_AT_ONCE, ...(cursor ? { cursor } : { order: 'asc' }) },
        { timeoutMs: READ_TIMEOUT_MS, maxBytes: MAX_MESSAGES_BYTES },
      );
      const messages = list(record(answer?.body)['data']).map(record);
      for (const message of messages) {
        if (message['type'] === 'user') plan += 1;
        putSecondMessage(said, message, folder, `plan-${plan}`);
        if (pace.isDue()) await pace.rest();
      }
      const next = messages.length > 0 ? words(record(record(answer?.body)['cursor'])['next']) : undefined;
      cursor = next === cursor ? undefined : next;
    } while (cursor);
    return said.finish({ title: titleOf(about), cwd: folder });
  }

  private async rows(cwd: string | undefined): Promise<readonly ProgramConversation[]> {
    const rows: ProgramConversation[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_SORTED_PAGES; page += 1) {
      const answer = await get(
        this.server,
        '/api/session',
        { limit: SORTED_AT_ONCE, ...(cursor ? { cursor } : { directory: cwd, order: 'desc' }) },
        { timeoutMs: LIST_TIMEOUT_MS, maxBytes: MAX_LIST_BYTES },
      );
      if (!answer) throw new CannotListConversationsError('This version of OpenCode does not list its conversations.');
      const sessions = list(record(answer.body)['data']).map(record);
      rows.push(...sessions.flatMap((session) => {
        const folder = words(record(session['location'])['directory']);
        return cwd && folder !== cwd ? [] : listed(session, folder) ?? [];
      }));
      cursor = words(record(record(answer.body)['cursor'])['next']);
      if (!cursor || sessions.length === 0) break;
    }
    return rows.toSorted((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0));
  }
}

function putSecondMessage(said: StoredMessages, message: Fields, cwd: string, planId: string): void {
  const times = record(message['time']);
  const createdAt = time(times['created']);
  if (message['type'] === 'user') {
    said.user(String(message['text'] ?? ''), createdAt, list(message['files']).flatMap((file) => {
      const { uri, name } = record(file);
      return attachment(undefined, name, uri) ?? [];
    }));
    return;
  }
  // The rest is OpenCode's own: reminders, changes of the model or agent, summaries.
  if (message['type'] !== 'assistant') return;
  const model = record(message['model']);
  said.use(modelName(model['providerID'], model['id']));
  for (const part of list(message['content']).map(record)) {
    const partTimes = record(part['time']);
    if (part['type'] === 'text') said.text(String(part['text'] ?? ''), time(partTimes['completed']) ?? createdAt);
    else if (part['type'] === 'reasoning') said.thinking(String(part['text'] ?? ''), time(partTimes['completed']) ?? createdAt);
    else if (part['type'] === 'tool') putSecondCall(said, part, cwd, planId, String(message['id']), createdAt);
  }
  if (message['error'] === undefined) return;
  if (/abort|interrupt/i.test(String(record(message['error'])['type'])) || message['finish'] === 'aborted') said.stopped();
  else said.failed(errorText(message['error']), time(times['completed']));
}

function putSecondCall(
  said: StoredMessages,
  part: Fields,
  cwd: string,
  planId: string,
  messageId: string,
  createdAt: number | undefined,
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
  if (state['status'] === 'completed') {
    said.result(callId, { status: 'done', ...callResult(name, input, state['content'], state['metadata'] ?? state['structured'], cwd) }, endedAt);
  } else if (state['status'] === 'error') {
    const why = errorText(state['error']);
    said.result(callId, { status: 'error', detail: why, error: why, output: { kind: 'text', text: why } }, endedAt);
  }
}
