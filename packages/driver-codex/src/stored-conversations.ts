/** The threads Codex has stored, asked of one `codex app-server` that runs for that alone. */
import { titleFrom, type ProgramConversation } from '@goodvibes/contracts';
import {
  CannotListConversationsError,
  idsOfTurns,
  StoredMessages,
  titleByRequest,
  writtenAt,
  type AddedMessages,
  type AddedMessagesQuestion,
  type KnownPosition,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import { positionOf, readAddedTurns, resultsOfCalls } from './external-turns.ts';
import { CodexRefusalError, type CodexAppServer } from './app-server.ts';
import { record, words, type Fields } from './fields.ts';
import { asTyped, putTurn } from './stored-turns.ts';
import { lastModelIn } from './thread-log.ts';
import { isUnknownRequest, records, time, turnsOf } from './thread-turns.ts';

/** Everything but helpers. Without these Codex names only the threads of its own terminal app and editors. */
const OWN_THREADS = { sourceKinds: ['cli', 'vscode', 'exec', 'appServer', 'unknown'], modelProviders: [] };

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
    const about = await this.about(id);
    if (!about) throw new Error('Codex no longer has this conversation.');
    const folder = words(about['cwd']) ?? cwd;
    const file = words(about['path']);
    const readAt = await writtenAt(file);
    const said = new StoredMessages();
    const pace = new Pace();
    let end: KnownPosition | undefined;
    for await (const turn of turnsOf(this.ask, id, { from: 'oldest' })) {
      await putTurn(said, turn, folder, pace);
      end = positionOf(turn, readAt);
    }
    const model = file ? await lastModelIn(file).catch(() => undefined) : undefined;
    return said.finish({ title: titleFrom(words(about['name']) ?? ''), cwd: folder, model, end });
  }

  async readAdded({ cwd, left, known }: AddedMessagesQuestion): Promise<AddedMessages> {
    const threadId = left.sessionId;
    const readAt = await writtenAt(words((await this.about(threadId))?.['path']));
    const ofTurns = idsOfTurns(left.turns);
    const added = await readAddedTurns({ ask: this.ask, threadId, cwd, known, readAt, isKnown: (id) => ofTurns.has(id) });
    return left.openCalls?.length ? { ...added, results: await resultsOfCalls(this.ask, threadId, left.openCalls, cwd) } : added;
  }

  isOver(): boolean {
    return this.server.hasEnded;
  }

  close(): Promise<void> {
    return this.end();
  }

  private async about(threadId: string): Promise<Fields | undefined> {
    return record((await this.ask('thread/read', { threadId, includeTurns: false }))?.['thread']);
  }

  private readonly ask = async (method: string, params: Fields): Promise<Fields | undefined> =>
    record(await this.server.request(method, params));
}

/** Nothing for a helper's thread and for one that is not kept. */
function listedThread(thread: Fields): ProgramConversation | undefined {
  const id = words(thread['id']);
  const cwd = words(thread['cwd']);
  if (!id || !cwd || thread['ephemeral'] === true) return undefined;
  if (words(thread['parentThreadId']) || words(thread['agentRole']) || record(thread['source'])?.['subAgent'] !== undefined) return undefined;
  const lastUsedAt = time(thread['recencyAt']) ?? time(thread['updatedAt']);
  return {
    id,
    title: titleFrom(words(thread['name']) ?? '') || titleByRequest(asTyped(words(thread['preview']) ?? '')),
    cwd,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
  };
}
