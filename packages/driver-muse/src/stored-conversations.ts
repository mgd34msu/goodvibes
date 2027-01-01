/** The conversations Muse has stored, asked of one `muse serve` that runs for that alone. */
import { titleFrom, type ProgramConversation } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  AskedProgram,
  CannotListConversationsError,
  orAborted,
  ProgramRefusalError,
  StoredMessages,
  titleByRequest,
  writtenAt,
  type AddedMessages,
  type StoredConversation,
  type StoredConversationPage,
  type StoredConversations,
} from '@goodvibes/driver-core';
import { Pace } from '@goodvibes/sandbox';
import { addedIn, positionOf } from './external-turns.ts';
import { record, records, time, words, type Json } from './fields.ts';
import type { MuseSubprocessLike } from './index.ts';
import { sentIn } from './stored-files.ts';
import { putItem } from './stored-items.ts';

/** Takes over a Muse that was just started, ready to be asked. It has ended when this throws. */
export async function openMuse(program: MuseSubprocessLike, signal: AbortSignal | undefined): Promise<AskedProgram> {
  const muse = new AskedProgram(program, 'Muse');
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
  const readWhole = async (sessionId: string): Promise<{ readonly read: Json; readonly about: Json; readonly readAt: number | undefined }> => {
    const read = await ask('session/read', { sessionId, excludeItems: false });
    const about = record(read['session']);
    return { read, about, readAt: await writtenAt(words(about['path'])) };
  };
  const outputsOf = (sessionId: string) => (params: Json): Promise<Json> => ask('item/readOutput', { sessionId, ...params });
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
      const { read, about, readAt } = await readWhole(id);
      const items = records(record(read['history'])['items']);
      const said = new StoredMessages();
      let requests = 0;
      const folder = words(about['workspaceRoot']) ?? cwd;
      const sent = await sentIn(read, items.filter(({ kind }) => kind === 'userMessage'));
      const pace = new Pace();
      for (const item of items) {
        if (item['kind'] === 'userMessage') requests += 1;
        await putItem(said, item, `plan-${requests}`, { sent, readOutput: outputsOf(id), cwd: folder });
        if (pace.isDue()) await pace.rest();
      }
      return said.finish({
        title: titleOf(about),
        cwd: folder,
        model: words(about['modelId']),
        end: positionOf(items.findLast((item) => words(item['turnId'])), readAt),
      });
    },
    readAdded: async ({ sessionId, cwd, left, known }): Promise<AddedMessages> => {
      const { read, readAt } = await readWhole(left.sessionId);
      return addedIn(read, { sessionId, cwd, known, readAt, readOutput: outputsOf(left.sessionId), openCalls: (left.openCalls ?? []).map(({ callId }) => callId) });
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
    title: titleOf(session) || titleByRequest(words(session['firstUserPrompt']) ?? ''),
    cwd,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
  };
}
