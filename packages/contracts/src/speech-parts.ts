import { spokenText } from './spoken-text.ts';

/** Short enough that the first sound comes soon, long enough to make the next part while this one plays. */
const PART_CHARS = 600;
/** The daemon makes a piece of each sentence, and takes 64 pieces at a time. */
const PART_SENTENCES = 30;
/** The daemon takes 4,096 characters at once. */
const LONGEST_WORD = 4_000;

interface PartSizes {
  readonly maxChars: number;
  readonly maxSentences: number;
  readonly longestWord: number;
}

function endOfPart(text: string, { maxChars, maxSentences, longestWord }: PartSizes): number {
  let sentences = 0;
  let end = 0;
  for (const match of text.matchAll(/[.!?](?=\s)|[。！？]|\n\s*\n/g)) {
    const after = match.index + match[0].length;
    if (after > maxChars || sentences === maxSentences) break;
    sentences += 1;
    end = after;
  }
  if (text.length <= maxChars && sentences < maxSentences) return text.length;
  if (end > 0) return end;
  // One long sentence ends after a word, and a long word stays whole.
  for (const match of text.matchAll(/\s|[，、；]/g)) {
    const after = match.index + 1;
    if (end > 0 && after > maxChars) break;
    end = after;
  }
  end ||= text.length;
  if (end <= longestWord) return end;
  // Not between the halves of a sign
  return /[\uD800-\uDBFF]/.test(text[longestWord - 1]!) ? longestWord - 1 : longestWord;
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
