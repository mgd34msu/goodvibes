/**
 * How search compares text. Apart from the schemas, so the web app does not load those when it starts.
 */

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
