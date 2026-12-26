/** The threads Codex has stored, asked of one `codex app-server` that runs for that alone. */
import { open, readFile, stat } from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { MAX_ATTACHMENT_BYTES, titleFrom, type AttachmentRecord, type ProgramConversation } from '@goodvibes/contracts';
import {
  CannotListConversationsError,
  readDataUrl,
  storedAttachment,
  StoredMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { hasRoom, Pace, TooLargeError } from '@goodvibes/sandbox';
import { CodexRefusalError, type CodexAppServer } from './app-server.ts';
import { REPORT_BEGINNING } from './ended-work.ts';
import { list, record, words, type Fields } from './fields.ts';
import { codexItemLabel, codexItemOutcome, codexItemOutput, isCodexWorkItem } from './tool-display.ts';

const TURNS_AT_ONCE = 50;
const ITEMS_AT_ONCE = 200;

/** Everything but helpers. Without these Codex names only the threads of its own terminal app and editors. */
const OWN_THREADS = { sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], modelProviders: [] };
/** What an editor puts in front of a request ends with this line. */
const EDITOR_REQUEST = '## My request for Codex:';
const UNKNOWN_REQUEST = /unknown (?:variant|method|request)|method not found|unsupported method/i;

export class CodexStoredConversations implements StoredConversations {
  constructor(
    private readonly server: CodexAppServer,
    private readonly end: () => Promise<void>,
  ) {}

  async list({ cwd, cursor, limit }: Parameters<StoredConversations['list']>[0]): Promise<StoredConversationPage> {
    const asked = { limit, sortKey: 'updated_at', ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) };
    const answer = await this.ask('thread/list', { ...asked, ...OWN_THREADS })
      // An older Codex does not know every kind of thread.
      .catch((err: unknown) => {
        if (!(err instanceof CodexRefusalError)) throw err;
        return this.ask('thread/list', asked);
      })
      .catch((err: unknown) => {
        if (!isUnknownRequest(err)) throw err;
        throw new CannotListConversationsError('This version of Codex does not list its conversations. A newer one does.');
      });
    const next = words(answer?.['nextCursor']);
    return {
      conversations: records(answer?.['data']).flatMap((thread) => listedThread(thread) ?? []),
      ...(next ? { cursor: next } : {}),
    };
  }

  async read({ id, cwd }: { readonly id: string; readonly cwd: string }): Promise<StoredConversation> {
    const about = record((await this.ask('thread/read', { threadId: id, includeTurns: false }))?.['thread']);
    if (!about) throw new Error('Codex no longer has this conversation.');
    const folder = words(about['cwd']) ?? cwd;
    const said = new StoredMessages();
    const pace = new Pace();
    for await (const turn of this.turns(id)) await putTurn(said, turn, folder, pace);
    const file = words(about['path']);
    const model = file ? await lastModelIn(file).catch(() => undefined) : undefined;
    return said.finish({ title: titleFrom(words(about['name']) ?? ''), cwd: folder, model });
  }

  isOver(): boolean {
    return this.server.hasEnded;
  }

  close(): Promise<void> {
    return this.end();
  }

  /** Oldest first. In parts, where Codex gives them: a long thread is too much for one answer. */
  private async *turns(threadId: string): AsyncGenerator<Fields> {
    let cursor: string | undefined;
    const size = { atOnce: TURNS_AT_ONCE };
    let itemsByTurn: ReadonlyMap<string, readonly unknown[]> | undefined;
    do {
      let page: Fields | undefined;
      try {
        page = await this.page('thread/turns/list', { threadId, itemsView: 'full', ...(cursor ? { cursor } : {}) }, size);
      } catch (err) {
        if (cursor || !isUnknownRequest(err)) throw err;
        const whole = await this.ask('thread/read', { threadId, includeTurns: true });
        yield* records(record(whole?.['thread'])?.['turns']);
        return;
      }
      for (const turn of records(page?.['data'])) {
        const isWhole = turn['itemsView'] === undefined || turn['itemsView'] === 'full';
        if (!isWhole) itemsByTurn ??= await this.itemsByTurn(threadId);
        yield isWhole ? turn : { ...turn, items: itemsByTurn?.get(String(turn['id'])) ?? turn['items'] };
      }
      const next = words(page?.['nextCursor']);
      cursor = next === cursor ? undefined : next;
    } while (cursor);
  }

  private async itemsByTurn(threadId: string): Promise<ReadonlyMap<string, readonly unknown[]>> {
    const byTurn = new Map<string, unknown[]>();
    const size = { atOnce: ITEMS_AT_ONCE };
    let cursor: string | undefined;
    do {
      const page = await this.page('thread/items/list', { threadId, ...(cursor ? { cursor } : {}) }, size);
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
  private async page(method: string, params: Fields, size: { atOnce: number }): Promise<Fields | undefined> {
    while (true) {
      try {
        return await this.ask(method, { ...params, limit: size.atOnce, sortDirection: 'asc' });
      } catch (err) {
        if (!(err instanceof TooLargeError) || size.atOnce === 1) throw err;
        size.atOnce = Math.ceil(size.atOnce / 4);
      }
    }
  }

  private async ask(method: string, params: Fields): Promise<Fields | undefined> {
    return record(await this.server.request(method, params));
  }
}

const isUnknownRequest = (err: unknown): boolean => err instanceof CodexRefusalError && UNKNOWN_REQUEST.test(err.message);

const records = (value: unknown): readonly Fields[] => list(value).map(record).filter((entry) => entry !== undefined);

/** Codex gives times in seconds. */
const time = (seconds: unknown): number | undefined =>
  typeof seconds === 'number' && seconds > 0 ? Math.round(seconds * 1000) : undefined;

/** Nothing for a helper's thread and for one that is not kept. */
function listedThread(thread: Fields): ProgramConversation | undefined {
  const id = words(thread['id']);
  const cwd = words(thread['cwd']);
  if (!id || !cwd || thread['ephemeral'] === true) return undefined;
  if (words(thread['parentThreadId']) || words(thread['agentRole']) || record(thread['source'])?.['subAgent'] !== undefined) return undefined;
  const lastUsedAt = time(thread['recencyAt']) ?? time(thread['updatedAt']);
  return {
    id,
    title: titleFrom(words(thread['name']) ?? asTyped(words(thread['preview']) ?? '')),
    cwd,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
  };
}

/** A request without what an editor put in front of it. */
function asTyped(sent: string): string {
  const at = sent.indexOf(EDITOR_REQUEST);
  return at < 0 ? sent : sent.slice(at + EDITOR_REQUEST.length).trim();
}

async function putTurn(said: StoredMessages, turn: Fields, cwd: string, pace: Pace): Promise<void> {
  const startedAt = time(turn['startedAt']);
  const completedAt = time(turn['completedAt']);
  const items = records(turn['items']);
  for (const [i, item] of items.entries()) {
    // Codex keeps no times for the single items.
    const at = i === items.length - 1 ? completedAt ?? startedAt : startedAt;
    const type = String(item['type'] ?? '');
    if (type === 'userMessage') await putRequest(said, item, startedAt);
    else if (type === 'agentMessage' || type === 'plan') said.text(String(item['text'] ?? ''), at);
    else if (type === 'reasoning') said.thinking(reasoningOf(item), at);
    else if (isCodexWorkItem(type)) putWork(said, `${String(turn['id'])}:${String(item['id'])}`, item, cwd, at);
    if (pace.isDue()) await pace.rest();
  }
  if (turn['status'] === 'interrupted') said.stopped();
  if (turn['status'] === 'failed') {
    said.failed(words(record(turn['error'])?.['message']) ?? 'Codex could not answer and did not say why.', completedAt);
  }
}

function reasoningOf(item: Fields): string {
  const paragraphs = (value: unknown): string => list(value).filter((part) => typeof part === 'string').join('\n\n');
  return paragraphs(item['summary']) || paragraphs(item['content']);
}

function putWork(said: StoredMessages, callId: string, item: Fields, cwd: string, at: number | undefined): void {
  said.call({ callId, toolName: String(item['type']), label: codexItemLabel(item, cwd) }, at);
  const { status, durationMs } = item;
  if (status === 'inProgress') return;
  said.result(callId, {
    status: status === 'failed' ? 'error' : status === 'declined' ? 'cancelled' : 'done',
    ...codexItemOutcome(item),
    output: codexItemOutput(item, cwd),
    ...(typeof durationMs === 'number' ? { tookMs: durationMs } : {}),
  }, undefined);
}

async function putRequest(said: StoredMessages, item: Fields, at: number | undefined): Promise<void> {
  const parts = records(item['content']);
  const text = parts.flatMap((part) => (part['type'] === 'text' ? words(part['text']) ?? [] : [])).join('\n');
  if (text.startsWith(REPORT_BEGINNING)) return;
  const attached: AttachmentRecord[] = [];
  for (const [i, part] of parts.entries()) {
    const picture = await pictureIn(part, `${String(item['id'])}-${i}`);
    if (picture) attached.push(picture);
  }
  said.user(asTyped(text), at, attached);
}

const PICTURE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};

/** A picture the user sent. One that was only a file is there as long as the file is. */
async function pictureIn(part: Fields, id: string): Promise<AttachmentRecord | undefined> {
  if (part['type'] === 'image') {
    const read = readDataUrl(String(part['url'] ?? ''));
    return read && storedAttachment(id, 'picture', read.mimeType, read.dataBase64);
  }
  const path = part['type'] === 'localImage' ? words(part['path']) : undefined;
  const type = path ? PICTURE_TYPES[extname(path).toLowerCase()] : undefined;
  if (!path || !type) return undefined;
  try {
    if ((await stat(path)).size > MAX_ATTACHMENT_BYTES) return undefined;
    return storedAttachment(id, basename(path), type, (await readFile(path)).toString('base64'));
  } catch {
    return undefined;
  }
}

const BLOCK_BYTES = 1024 * 1024;
const LINE_BREAK = 10;
const TURN_SETTINGS = '"turn_context"';

/** The model of the newest turn, which only Codex' own record of the thread names. It is read from its end. */
async function lastModelIn(path: string): Promise<string | undefined> {
  if (!path.endsWith('.jsonl')) return undefined;
  const file = await open(path, 'r');
  const pace = new Pace();
  try {
    /** The line whose beginning is still to be read. */
    let line: readonly Buffer[] = [];
    for (let end = (await file.stat()).size; end > 0;) {
      const start = Math.max(0, end - BLOCK_BYTES);
      let block = Buffer.alloc(end - start);
      await file.read(block, 0, block.length, start);
      for (let at = block.lastIndexOf(LINE_BREAK); at >= 0; at = block.lastIndexOf(LINE_BREAK)) {
        const model = modelIn([block.subarray(at + 1), ...line]);
        if (model) return model;
        line = [];
        block = block.subarray(0, at);
      }
      // One that is too long for the memory is a picture or what a command printed, and has no model.
      line = hasRoom((line.length + 1) * BLOCK_BYTES) ? [block, ...line] : [];
      end = start;
      if (pace.isDue()) await pace.rest();
    }
    return modelIn(line);
  } finally {
    await file.close();
  }
}

function modelIn(parts: readonly Buffer[]): string | undefined {
  const line = parts.length === 1 ? parts[0]! : Buffer.concat(parts);
  if (!line.includes(TURN_SETTINGS)) return undefined;
  try {
    const entry = record(JSON.parse(line.toString('utf8')));
    return entry?.['type'] === 'turn_context' ? words(record(entry['payload'])?.['model']) : undefined;
  } catch {
    // Being written.
    return undefined;
  }
}
