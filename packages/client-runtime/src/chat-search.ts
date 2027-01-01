/** The search over all chats, as every client asks for it and says what came. */
import { firstChars, shownMessage, type FoundChat, type FoundChats, type MessageRecord, type SessionRecord } from '@goodvibes/contracts';
import { StoppedCallError } from './rpc-call-liveness.ts';
import type { GoodVibesClient } from './client.ts';
import { whyNotDone } from './connection-errors.ts';

/** What a service that doesn't count by chat answers. */
interface FoundMessages {
  readonly sessions: readonly Pick<SessionRecord, 'id' | 'title' | 'updatedAt'>[];
  readonly messages: readonly {
    readonly sessionId: string;
    readonly sessionTitle: string;
    readonly message: Pick<MessageRecord, 'role' | 'content' | 'createdAt'>;
  }[];
}

/** The chats with these words in their title or messages, from `offset` on. `signal` ends the search in the service too. */
export async function searchChats(
  client: Pick<GoodVibesClient, 'call'>,
  query: string,
  { offset, limit, signal }: { readonly offset: number; readonly limit: number; readonly signal?: AbortSignal | undefined },
): Promise<FoundChats> {
  const found = await client.call<FoundChats | FoundMessages>('session.search', { query, byChat: true, offset, limit }, { signal });
  if ('chats' in found) return found;
  const chats = new Map<string, FoundChat>();
  for (const { id, title, updatedAt } of found.sessions) chats.set(id, { sessionId: id, title, updatedAt, isTitle: true, hits: 0 });
  for (const { sessionId, sessionTitle, message } of found.messages) {
    const known = chats.get(sessionId);
    const excerpt = known?.excerpt ?? firstChars(shownMessage(message), 160);
    chats.set(sessionId, known
      ? { ...known, hits: known.hits + 1, excerpt }
      : { sessionId, title: sessionTitle, updatedAt: message.createdAt, isTitle: false, hits: 1, excerpt });
  }
  return { chats: [...chats.values()].slice(offset, offset + limit), total: chats.size };
}

/** What stands where the found chats would, when the search ended without them. */
export const searchProblem = (err: unknown): string =>
  (err instanceof StoppedCallError ? 'Search stopped' : whyNotDone('Search failed', err));

/** "12 matches", or that only the title holds the words. */
export const foundText = ({ hits }: FoundChat): string => (hits === 0 ? 'title' : `${hits} ${hits === 1 ? 'match' : 'matches'}`);
