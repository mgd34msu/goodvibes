/**
 * How search compares text. Apart from the schemas, so the web app does not load those when it starts.
 */
import { withoutFileTexts } from './message-files.ts';

/** Letters that are written with a mark but don't come apart into letter and mark. */
const WHOLE_LETTERS: Readonly<Record<string, string>> = {
  ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', đ: 'd', ł: 'l', ı: 'i', ς: 'σ',
};

/** Text without capitals and accents: "Übersicht", "übersicht" and "ubersicht" become the same word. */
export function foldSearchText(text: string): string {
  if (/^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]+/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[ßæœøđłıς]/g, (letter) => WHOLE_LETTERS[letter] ?? letter);
}

/** The different words of a search, folded; text matches when it holds every one of them. */
export function foldedSearchTerms(query: string, maxTerms = 24): readonly string[] {
  return [...new Set(foldSearchText(query).split(/\s+/).filter(Boolean))].slice(0, maxTerms);
}

export function holdsEveryTerm(foldedText: string, terms: readonly string[]): boolean {
  return terms.every((term) => foldedText.includes(term));
}

/** Where the first of the terms that the text holds stands in it, or 0. */
function firstTermAt(text: string, terms: readonly string[]): number {
  const folded = foldSearchText(text);
  const term = terms.find((one) => folded.includes(one));
  if (term === undefined) return 0;
  // Folding can change the length, and a term has no space in it
  if (folded.length === text.length) return folded.indexOf(term);
  for (const word of text.matchAll(/\S+/g)) if (foldSearchText(word[0]).includes(term)) return word.index;
  return 0;
}

/** The piece of a message around the first word that was searched for, on one line. Only words that nobody wrote in it are shown in its files. */
export function textAroundTerm(content: string, terms: readonly string[], chars = 160): string {
  const { text: written } = withoutFileTexts(content);
  const text = written === content || holdsEveryTerm(foldSearchText(written), terms) ? written : content;
  // The words between signs too, which a search for words finds one by one
  const at = firstTermAt(text, [...terms, ...terms.flatMap((term) => term.split(/[^\p{L}\p{N}]+/u)).filter(Boolean)]);
  const before = text.slice(Math.max(0, at - Math.floor(chars / 4)), at);
  const isFromStart = before.length === at;
  // Begins with a whole word where there is one, and never with half a character
  const begin = isFromStart ? 0 : at - before.replace(/^\S*\s|^[\udc00-\udfff]/u, '').length;
  const near = text.slice(begin, begin + chars * 2);
  const piece = [...near.replace(/\s+/g, ' ').trim()];
  const isToEnd = piece.length <= chars && begin + near.length >= text.length;
  return `${isFromStart ? '' : '…'}${piece.slice(0, chars).join('')}${isToEnd ? '' : '…'}`;
}

/** A chat that a search found. */
export interface FoundChat {
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: number;
  /** Whether its title holds all words of the search. */
  readonly isTitle: boolean;
  /** How many of its messages hold them. */
  readonly hits: number;
  /** A piece of the message that fits best. */
  readonly excerpt?: string | undefined;
}

export interface FoundChats {
  readonly chats: readonly FoundChat[];
  /** How many there are on all pages. */
  readonly total: number;
}
