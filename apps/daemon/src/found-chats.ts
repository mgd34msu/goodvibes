import { foldedSearchTerms, foldSearchText, holdsEveryTerm, textAroundTerm, type FoundChats } from '@goodvibes/contracts';
import { chatsInOrder, type ChatSearch, type EventSink } from '@goodvibes/kernel';

interface CleanedHits {
  hits: number;
  best: { readonly text: string; readonly score: number; readonly at: number };
}

/** The search over all chats for a caller who sees texts only cleaned: it finds and counts what still holds the words then. */
export async function findCleanedChats(
  sink: EventSink, search: ChatSearch, clean: (text: string) => string, signal?: AbortSignal,
): Promise<FoundChats> {
  const { query, limit, offset, sessionIds } = search;
  const terms = foldedSearchTerms(query);
  if (terms.length === 0) return { chats: [], total: 0 };
  const allowed = sessionIds && new Set(sessionIds);
  const holds = (text: string): boolean => holdsEveryTerm(foldSearchText(text), terms);
  const found = new Map<string, CleanedHits>();
  for (let after: number | undefined = 0; after !== undefined;) {
    const { texts, next } = await sink.foundTexts(query, after, signal);
    for (const { sessionId, text: stored, score, at } of texts) {
      if (allowed && !allowed.has(sessionId)) continue;
      const text = clean(stored);
      if (!holds(text)) continue;
      const known = found.get(sessionId);
      if (!known) found.set(sessionId, { hits: 1, best: { text, score, at } });
      else {
        known.hits += 1;
        if (score < known.best.score) known.best = { text, score, at };
      }
    }
    after = next;
  }
  const chats = chatsInOrder(sink.listSessions().flatMap(({ id, title: stored, updatedAt }) => {
    if (allowed && !allowed.has(id)) return [];
    const title = clean(stored);
    const isTitle = holds(title);
    const hits = found.get(id);
    return isTitle || hits ? [{ sessionId: id, title, updatedAt, isTitle, hits: hits?.hits ?? 0, best: hits?.best }] : [];
  }));
  return {
    total: chats.length,
    chats: chats.slice(offset, offset + limit).map(({ best, ...chat }) => ({ ...chat, ...(best ? { excerpt: textAroundTerm(best.text, terms) } : {}) })),
  };
}
