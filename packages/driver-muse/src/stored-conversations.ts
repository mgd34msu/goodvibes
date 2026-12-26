/** The conversations Muse has stored, asked of one `muse serve` that runs for that alone. */
import { titleFrom, type AttachmentRecord, type ProgramConversation } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  AskedProgram,
  CannotListConversationsError,
  describeTaskList,
  orAborted,
  ProgramRefusalError,
  readTaskList,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import type { MuseSubprocessLike } from './index.ts';

type Json = Readonly<Record<string, unknown>>;

const record = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const records = (value: unknown): readonly Json[] => (Array.isArray(value) ? value.map(record) : []);
/** The first of these that says something. */
const words = (...values: readonly unknown[]): string | undefined =>
  values.find((value): value is string => typeof value === 'string' && value.trim() !== '')?.trim();
const time = (value: unknown): number | undefined => {
  const at = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  return Number.isFinite(at) && at > 0 ? at : undefined;
};

/** Takes over a Muse that was just started, ready to be asked. It has ended when this throws. */
export async function openMuse(program: MuseSubprocessLike, signal: AbortSignal | undefined): Promise<AskedProgram> {
  const muse = new AskedProgram(program);
  try {
    const opened = record(await orAborted(muse.request('initialize', {
      clientInfo: { name: 'goodvibes', title: 'GoodVibes', version: GOODVIBES_VERSION },
      capabilities: { requestedCapabilities: [] },
    }), signal));
    const version = record(opened['schema'])['version'];
    if (version !== undefined && version !== 1) {
      throw new Error(`Muse speaks version ${String(version)} of its protocol; GoodVibes knows version 1.`);
    }
    muse.tell('initialized');
    return muse;
  } catch (err) {
    await muse.close();
    throw err;
  }
}

/** Takes over a Muse that was just started, and ends it. */
export async function openMuseConversations(program: MuseSubprocessLike, signal?: AbortSignal): Promise<StoredConversations> {
  const muse = await openMuse(program, signal);
  // Muse takes a command id on everything but the opening message.
  const ask = async (method: string, params: Json): Promise<Json> => {
    try {
      return record(await muse.request(method, { ...params, commandId: Bun.randomUUIDv7() }));
    } catch (err) {
      if (!(err instanceof ProgramRefusalError) || !err.isUnknownMethod) throw err;
      throw new CannotListConversationsError('This version of Muse does not list its conversations. A newer one does.');
    }
  };
  return {
    list: async ({ cwd, cursor, limit }): Promise<StoredConversationPage> => {
      const page = await ask('session/list', {
        limit, ...(cwd ? { workspaceRoot: cwd } : {}), ...(cursor ? { cursor } : {}),
      });
      const next = words(page['nextCursor']);
      return {
        conversations: records(page['sessions']).flatMap((session) => {
          const row = listed(session);
          return row && (!cwd || row.cwd === cwd) ? row : [];
        }),
        ...(next ? { cursor: next } : {}),
      };
    },
    read: async ({ id, cwd }): Promise<StoredConversation> => {
      const { session, history } = await ask('session/read', { sessionId: id, excludeItems: false });
      const about = record(session);
      const said = new StoredMessages();
      let requests = 0;
      const pace = new Pace();
      for (const item of records(record(history)['items'])) {
        if (item['kind'] === 'userMessage') requests += 1;
        putItem(said, item, `plan-${requests}`);
        if (pace.isDue()) await pace.rest();
      }
      return said.finish({ title: titleOf(about), cwd: words(about['workspaceRoot']) ?? cwd, model: words(about['modelId']) });
    },
    isOver: () => muse.isOver,
    close: () => muse.close(),
  };
}

/** The name the user gave, else Muse's own. */
const titleOf = (session: Json): string => titleFrom(words(session['name'], session['generatedName'], session['title']) ?? '');

/** Nothing for a helper's conversation. */
function listed(session: Json): ProgramConversation | undefined {
  const id = words(session['sessionId']);
  const cwd = words(session['workspaceRoot']);
  if (!id || !cwd || session['kind'] === 'subagent' || words(session['parentSessionId'])) return undefined;
  const lastUsedAt = time(session['lastActivityAt']) ?? time(session['updatedAt']);
  return {
    id,
    title: titleOf(session) || titleFrom(words(session['firstUserPrompt']) ?? ''),
    cwd,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
  };
}

function putItem(said: StoredMessages, item: Json, planId: string): void {
  const { kind, status } = item;
  if (item['retracted'] === true) return;
  const at = time(item['recordedAt']);
  if (kind === 'userMessage') {
    said.user(words(item['displayText'], item['text'], textIn(item['content'])) ?? '', at, picturesIn(item));
  } else if (kind === 'agentMessage' || kind === 'message') {
    said.text(words(item['text'], textIn(item['content'])) ?? '', at);
  } else if (kind === 'reasoning' || kind === 'thinking') {
    said.thinking(words(item['text'], item['summary'], textIn(item['summary'])) ?? '', at);
  } else if (kind === 'toolCall' || kind === 'commandExecution' || kind === 'tool' || kind === 'webSearch') {
    putCall(said, item, planId, at);
  } else if (kind === 'error') {
    said.failed(words(item['message'], item['text'], item['fallbackText']) ?? 'Muse could not answer and did not say why.', at);
  }
  if ((kind === 'agentMessage' || kind === 'toolCall') && (status === 'cancelled' || status === 'interrupted')) said.stopped();
}

const textIn = (content: unknown): string => records(content).flatMap((part) => words(part['text']) ?? []).join('\n');

function picturesIn(item: Json): readonly AttachmentRecord[] {
  return records(item['content']).flatMap((part, i) => (part['type'] === 'image'
    ? storedAttachment(`${String(item['itemId'])}-${i}`, 'picture', String(part['mediaType'] ?? ''), String(part['base64Data'] ?? '')) ?? []
    : []));
}

function putCall(said: StoredMessages, item: Json, planId: string, at: number | undefined): void {
  const { status } = item;
  const toolName = words(item['toolName'], item['tool'], item['name']) ?? String(item['kind']);
  if (toolName === 'write_todos') {
    const steps = readTaskList(record(item['input'])['items'] ?? record(item['input'])['todos'] ?? item['items']);
    const shown = describeTaskList(steps ?? []);
    if (!shown) return;
    said.call({ callId: planId, ...shown.call }, at);
    said.result(planId, { status: 'done', ...shown.result }, undefined);
    return;
  }
  const callId = words(item['itemId'], item['callId']);
  if (!callId) return;
  said.call({ callId, toolName, label: words(item['label'], item['title'], item['commandText'], item['objective'], item['summary']) ?? `Muse ${toolName}` }, at);
  if (status === 'inProgress' || status === 'cancelled' || status === 'interrupted') return;
  const text = words(item['visibleOutput'], item['output'], item['detail'], item['error'], record(item['error'])['message']);
  const isError = status === 'failed' || status === 'declined' || status === 'error' || item['isError'] === true;
  said.result(callId, {
    status: isError ? 'error' : 'done',
    detail: text,
    ...(isError ? { error: text ?? 'Tool error' } : {}),
    ...(text ? { output: { kind: 'text', text } } : {}),
  }, undefined);
}
