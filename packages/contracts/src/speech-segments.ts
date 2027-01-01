import { spokenText } from './spoken-text.ts';
import { cutAt } from './text-truncation.ts';

/** Short enough that the first sound comes soon, long enough to make the next part while this one plays. */
const PART_CHARS = 600;
/** The daemon makes a piece of each sentence, and takes 64 pieces at a time. */
const PART_SENTENCES = 30;
/** The daemon takes 4,096 characters at once. */
const LONGEST_WORD = 4_000;

/**
 * The mark of each script that ends a sentence. Chinese and Japanese put no space after it, and what closes a quotation or a
 * bold passage belongs to the sentence. A blank line ends one too: what follows "Here is the translation:" may be in another language.
 */
const SENTENCE_END = /[.!?؟۔։।॥။።។](?=\s)|[。！？｡]+[」』”’"'）)】》〉\]*_~]*|\n\s*\n/g;
const PHRASE_END = /\s|[，、；：]/g;

function* endsOf(text: string, end: RegExp): Iterable<number> {
  for (const match of text.matchAll(end)) yield match.index + match[0].length;
}

/** Where the first sentence of a text ends; 0 when none does yet. */
export function endOfSentence(text: string): number {
  for (const end of endsOf(text, SENTENCE_END)) return end;
  return 0;
}

/** Where the first `maxChars` characters of one long sentence end after a word. The word stays whole when there is no other before it. */
export function endOfWords(text: string, maxChars: number): number {
  let end = 0;
  for (const after of endsOf(text, PHRASE_END)) {
    if (end > 0 && after > maxChars) break;
    end = after;
  }
  return end;
}

interface PartSizes {
  readonly maxChars: number;
  readonly maxSentences: number;
  readonly longestWord: number;
}

function endOfPart(text: string, { maxChars, maxSentences, longestWord }: PartSizes): number {
  let sentences = 0;
  let end = 0;
  for (const after of endsOf(text, SENTENCE_END)) {
    if (after > maxChars || sentences === maxSentences) break;
    sentences += 1;
    end = after;
  }
  if (text.length <= maxChars && sentences < maxSentences) return text.length;
  if (end > 0) return end;
  end = endOfWords(text, maxChars) || text.length;
  return end <= longestWord ? end : cutAt(text, longestWord);
}

function partsOf(text: string, sizes: PartSizes): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest) {
    const end = endOfPart(rest, sizes);
    parts.push(rest.slice(0, end).trim());
    rest = rest.slice(end).trim();
  }
  return parts;
}

/** Takes the words of a message apart at the ends of sentences, for speaking one part after the other. */
export function splitForSpeech(text: string, maxChars = PART_CHARS, maxSentences = PART_SENTENCES): string[] {
  return partsOf(spokenText(text), { maxChars, maxSentences, longestWord: LONGEST_WORD });
}

/** Takes words apart for a speech service that takes no more than `maxChars` in one request. */
export function speechRequests(words: string, maxChars: number): string[] {
  return partsOf(words, { maxChars, maxSentences: Infinity, longestWord: maxChars });
}
