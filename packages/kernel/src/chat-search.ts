/** The search over all conversations, which counts chats and not messages. Runs in the reading thread, or in the service itself. */
import type { SQLQueryBindings } from 'bun:sqlite';
import { textAroundTerm } from '@goodvibes/contracts/message-files';
import {
  foldedSearchTerms,
  foldSearchText,
  holdsEveryTerm,
  type FoundChat,
  type FoundChats,
} from '@goodvibes/contracts/search-text';
import { UNINDEXED_ROWS } from '@goodvibes/sandbox';
import { buildFts5MatchQuery, isFts5StructuralCorruptionError } from './sqlite-read-worker.ts';
import type { NextWord } from './word-index.ts';

export interface ChatSearch {
  readonly query: string;
  readonly limit: number;
  readonly offset: number;
  /** Only these sessions count. Without it all do. */
  readonly sessionIds?: readonly string[] | undefined;
  /** These don't count, because no list shows them. */
  readonly leftOut?: readonly string[] | undefined;
}

/** Whether a session counts for this search. */
export function countsIn({ sessionIds, leftOut }: ChatSearch): (sessionId: string) => boolean {
  const allowed = sessionIds && new Set(sessionIds);
  const out = new Set(leftOut);
  return (sessionId) => !out.has(sessionId) && (!allowed || allowed.has(sessionId));
}

type ReadAll = <Row>(sql: string, params: readonly SQLQueryBindings[]) => Row[];

/** How well a message fits, the lower the better, and when it was written. */
interface Fit {
  readonly score: number;
  readonly at: number;
}

interface TextRow extends Fit {
  readonly session_id: string;
  readonly row: number;
  readonly content: string;
}

/** Where the messages with the words of a search are read from. */
interface Source {
  readonly from: string;
  readonly row: string;
  readonly score: string;
  readonly param: string;
}

/** A search for words finds beginnings of words; one without a letter or digit looks for exactly those characters. */
const BY_WORDS = {
  from: 'messages_fts JOIN messages m ON m.rowid = messages_fts.rowid WHERE messages_fts MATCH ?',
  row: 'messages_fts.rowid',
  score: 'bm25(messages_fts)',
};
const BY_CHARACTERS = { from: 'messages m WHERE INSTR(LOWER(m.content), ?) > 0', row: 'm.rowid', score: '-m.created_at' };

/**
 * Reads with the index of words, and without it when there is none, so no `words` of it, or when it can't answer.
 * `onBroken` is told when it is broken for good.
 */
function withSource<T>(query: string, words: NextWord | undefined, onBroken: () => void, read: (source: Source, isByWords: boolean) => T): T {
  const match = words ? buildFts5MatchQuery(query, words) : null;
  if (match !== null) {
    try {
      return read({ ...BY_WORDS, param: match }, true);
    } catch (err) {
      if (isFts5StructuralCorruptionError(err)) onBroken();
    }
  }
  return read({ ...BY_CHARACTERS, param: query.toLowerCase() }, false);
}

/** The messages with the words of a search that the index of words doesn't hold. */
function unindexedRows(all: ReadAll, query: string): TextRow[] {
  const terms = foldedSearchTerms(query).filter((term) => /[\p{L}\p{N}]/u.test(term));
  return all<{ row: number }>(UNINDEXED_ROWS, []).flatMap(({ row }) => all<TextRow>(
    'SELECT session_id, rowid AS row, 0 AS score, created_at AS at, content FROM messages WHERE rowid = ?', [row],
  ).filter(({ content }) => holdsEveryTerm(foldSearchText(content), terms)));
}

interface Hits extends Fit {
  readonly hits: number;
  /** The message that fits best. */
  readonly row: number;
}

function hitsPerChat(all: ReadAll, query: string, words: NextWord | undefined, onBroken: () => void): Map<string, Hits> {
  return withSource(query, words, onBroken, ({ from, row, score, param }, isByWords) => {
    // The other columns are those of the message with the lowest score
    const chats = new Map(all<Hits & { readonly session_id: string }>(`
      WITH found AS MATERIALIZED (SELECT m.session_id, ${row} AS row, m.created_at AS at, ${score} AS score FROM ${from})
      SELECT session_id, COUNT(*) AS hits, MIN(score) AS score, row, at FROM found GROUP BY session_id`, [param]).map((chat) => [chat.session_id, chat]));
    for (const written of isByWords ? unindexedRows(all, query) : []) {
      const known = chats.get(written.session_id);
      chats.set(written.session_id, known ? { ...known, hits: known.hits + 1 } : { ...written, hits: 1 });
    }
    return chats;
  });
}

/** Those with the words in the title first, last changed first, and then those whose message fits best. */
export function chatsInOrder<T extends { readonly isTitle: boolean; readonly updatedAt: number; readonly best?: Fit | undefined }>(chats: readonly T[]): T[] {
  return [...chats].sort((a, b) => (a.isTitle || b.isTitle
    ? Number(b.isTitle) - Number(a.isTitle) || b.updatedAt - a.updatedAt
    : (a.best?.score ?? 0) - (b.best?.score ?? 0) || (b.best?.at ?? 0) - (a.best?.at ?? 0)));
}

/** The chats whose title or messages hold all words of the search. */
export function findChats(all: ReadAll, search: ChatSearch, words: NextWord | undefined, onBroken: () => void): FoundChats {
  const { query: typed, limit, offset } = search;
  const query = typed.trim();
  const terms = foldedSearchTerms(query);
  if (terms.length === 0) return { chats: [], total: 0 };
  const counts = countsIn(search);
  const hits = hitsPerChat(all, query, words, onBroken);
  const chats = chatsInOrder(all<{ id: string; title: string; updated_at: number }>('SELECT id, title, updated_at FROM sessions', [])
    .flatMap(({ id, title, updated_at: updatedAt }) => {
      const best = hits.get(id);
      const isTitle = holdsEveryTerm(foldSearchText(title), terms);
      return (isTitle || best) && counts(id) ? [{ id, title, updatedAt, isTitle, best }] : [];
    }));
  return {
    total: chats.length,
    chats: chats.slice(offset, offset + limit).map(({ id, title, updatedAt, isTitle, best }): FoundChat => {
      const text = best && all<{ content: string }>('SELECT content FROM messages WHERE rowid = ?', [best.row])[0]?.content;
      return { sessionId: id, title, updatedAt, isTitle, hits: best?.hits ?? 0, ...(text ? { excerpt: textAroundTerm(text, terms) } : {}) };
    }),
  };
}

export interface FoundText extends Fit {
  readonly sessionId: string;
  readonly text: string;
}

export interface FoundTexts {
  readonly texts: readonly FoundText[];
  /** Where the next piece begins. Without it this was the last. */
  readonly next?: number | undefined;
}

const TEXTS_PER_PIECE = 200;

/** The texts of the messages that hold all words of a search, piece by piece, for the caller who gets to see them only cleaned. */
export function foundTexts(all: ReadAll, typed: string, after: number, words: NextWord | undefined, onBroken: () => void): FoundTexts {
  const query = typed.trim();
  if (!query) return { texts: [] };
  return withSource(query, words, onBroken, ({ from, row, score, param }, isByWords) => {
    const rows = all<TextRow>(`
      SELECT m.session_id, ${row} AS row, m.created_at AS at, ${score} AS score, m.content
      FROM ${from} AND ${row} > ? ORDER BY ${row} LIMIT ${TEXTS_PER_PIECE}`, [param, after]);
    const isLast = rows.length < TEXTS_PER_PIECE;
    return {
      texts: [...rows, ...(isLast && isByWords ? unindexedRows(all, query) : [])]
        .map(({ session_id: sessionId, content: text, score: fit, at }) => ({ sessionId, text, score: fit, at })),
      ...(isLast ? {} : { next: rows.at(-1)?.row }),
    };
  });
}
