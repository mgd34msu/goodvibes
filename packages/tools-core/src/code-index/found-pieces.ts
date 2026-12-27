/** What a search of the code index found: in which order it is given, and what is shown of it. */
import { firstChars } from '@goodvibes/contracts';
import { CALL_LIMIT_MS, isTooLongToRead, JUDGMENT_FAILURE_REASONS, JudgmentError, mapLimit, withCallLimit, type JudgmentPort } from '@goodvibes/judgment';
import { codeSearchRerankBattery } from '../batteries.ts';
import { MAX_CHUNK_EMBED_CHARS } from './chunking.ts';
import { errorText } from './index-build.ts';
import type { FoundPiece } from './index-search.ts';
import type { CodeIndexSearchHit } from './store.ts';
import { whereFound } from './text-pieces.ts';

const SNIPPET_CHARS = 600;
export const MAX_EMBED_QUERY_CHARS = 4_096;
/** The decision model is asked about so many pieces for one search at most, and about so many at once. */
const MOST_ASKED = 20;
const ASKED_AT_ONCE = 8;
/** How well a piece fits of which the decision model says neither that it does nor that it doesn't. */
const UNSURE = 0.5;

export interface FoundText extends FoundPiece {
  /** What stands in the piece now. Missing when that can't be read. */
  readonly text: string | undefined;
  readonly retrieval: CodeIndexSearchHit['retrieval'];
}

/** About how many pieces the decision model is asked when `limit` are wanted: some more, so that others can take their place. */
export const askedAbout = (limit: number): number => Math.min(MOST_ASKED, limit * 2);

/** The decision model answered, but says neither yes nor no about this piece, or can't read so much. Others it may well judge. */
const isAboutThePiece = (err: unknown): boolean =>
  isTooLongToRead(err) || (err instanceof JudgmentError && (err.reason === 'abstained' || err.reason === 'malformed-response'));

/**
 * The pieces in the order in which they fit by what the decision model says, when there is one. It is asked about the first
 * of `choice`; the others follow them. When it fails, the pieces stay as they are, since a part of the answers can't be
 * compared with the rest. `problem` says what is missing, and why.
 */
export async function inDecidedOrder<T extends FoundText>(
  port: JudgmentPort | undefined,
  query: string,
  found: readonly T[],
  limit: number,
  signal: AbortSignal | undefined,
  choice: readonly T[] = found,
): Promise<{ readonly pieces: readonly T[]; readonly problem?: string | undefined }> {
  const asked = choice.slice(0, askedAbout(limit));
  if (!port || asked.length < 2) return { pieces: found };
  const wanted = firstChars(query, MAX_EMBED_QUERY_CHARS);
  const answers = new Map<string, Promise<number>>();
  const howWellFits = async ({ piece: { path, symbol }, text = `${path}:${symbol}` }: T): Promise<number> => {
    // Of a long function the part with the words, no longer than what the index makes one vector of.
    const snippet = firstChars(text.slice(whereFound(text, query, MAX_CHUNK_EMBED_CHARS)), MAX_CHUNK_EMBED_CHARS);
    const state = { query: wanted, path, ...(symbol ? { symbol } : {}), snippet };
    // The pieces of one long function all show the same place.
    const question = JSON.stringify(state);
    const answer = answers.get(question) ?? withCallLimit(port, CALL_LIMIT_MS, signal, async (limited) => {
      const { readings } = await codeSearchRerankBattery.run(port, state, { site: 'tools-core.code-index.rerank', signal: limited });
      return readings.relevant.probability;
    });
    answers.set(question, answer);
    return answer;
  };
  const unanswered: unknown[] = [];
  try {
    const judged = await mapLimit(asked, ASKED_AT_ONCE, async (one): Promise<T> => {
      try {
        return { ...one, score: await howWellFits(one) };
      } catch (err) {
        if (!isAboutThePiece(err)) throw err;
        unanswered.push(err);
        return { ...one, score: UNSURE };
      }
    });
    if (unanswered.length === asked.length) throw unanswered[0];
    judged.sort((a, b) => b.score - a.score);
    const least = judged.at(-1)?.score ?? 0;
    const isAsked = new Set(asked);
    return {
      pieces: [...judged, ...found.filter((one) => !isAsked.has(one)).map((one) => ({ ...one, score: Math.min(one.score, least) }))],
      ...(unanswered.length > 0 ? { problem: `The decision model could not judge ${unanswered.length} of the ${asked.length} hits it was asked about.` } : {}),
    };
  } catch (err) {
    if (signal?.aborted) throw new Error('Code index search aborted.');
    const why = err instanceof JudgmentError && err.reason ? `. ${JUDGMENT_FAILURE_REASONS[err.reason]}` : `: ${errorText(err)}.`;
    return { pieces: found, problem: `The decision model did not put the hits in order${why}` };
  }
}

export const hitOf = ({ piece, text, score, retrieval }: FoundText, query: string): CodeIndexSearchHit => ({
  chunkId: piece.chunk_id,
  path: piece.path,
  lang: piece.lang,
  symbol: piece.symbol,
  kind: piece.kind,
  startLine: piece.start_line,
  endLine: piece.end_line,
  score,
  retrieval,
  snippet: text === undefined
    ? undefined
    : firstChars(text.slice(whereFound(text, query, SNIPPET_CHARS, retrieval === 'semantic' ? 0 : undefined)), SNIPPET_CHARS),
});
