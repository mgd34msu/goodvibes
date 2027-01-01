/** Which words of a changed line are different, so only those stand out. */

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

export interface ChangedWords {
  /** How much of the two lines is the same, from 0 to 1. */
  readonly likeness: number;
  readonly before: readonly TextRange[];
  readonly after: readonly TextRange[];
}

/** Lines less alike than this are different lines, not one line changed. */
const MIN_LIKENESS = 0.4;
const MAX_WORDS = 300;

const splitWords = (text: string): string[] => text.match(/[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu) ?? [];

/** The runs of words not marked as shared, joined over the spaces between them. */
function changedRuns(words: readonly string[], shared: readonly boolean[]): TextRange[] {
  const runs: TextRange[] = [];
  let at = 0;
  let bridge = false;
  words.forEach((word, i) => {
    const isSpace = word.trim() === '';
    if (!shared[i] && !isSpace) {
      const last = runs.at(-1);
      if (last && bridge) runs[runs.length - 1] = { start: last.start, end: at + word.length };
      else runs.push({ start: at, end: at + word.length });
      bridge = true;
    } else if (!isSpace) {
      bridge = false;
    }
    at += word.length;
  });
  return runs;
}

/** Compare two lines word by word, or undefined when they have too little in common. */
export function changedWords(before: string, after: string): ChangedWords | undefined {
  const a = splitWords(before);
  const b = splitWords(after);
  if (a.length === 0 || b.length === 0 || a.length > MAX_WORDS || b.length > MAX_WORDS) return undefined;
  // Longest common run of words: `best[i][j]` for the words from i and j on, by length of text.
  const wide = b.length + 1;
  const best = new Uint32Array((a.length + 1) * wide);
  const weight = (word: string): number => (word.trim() === '' ? 0 : word.length);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      const skip = Math.max(best[(i + 1) * wide + j]!, best[i * wide + j + 1]!);
      best[i * wide + j] = a[i] === b[j] ? Math.max(skip, best[(i + 1) * wide + j + 1]! + weight(a[i]!)) : skip;
    }
  }
  const size = (words: readonly string[]): number => words.reduce((n, w) => n + weight(w), 0);
  const total = size(a) + size(b);
  const likeness = total === 0 ? 0 : (2 * best[0]!) / total;
  if (likeness < MIN_LIKENESS) return undefined;
  const sharedA = a.map(() => false);
  const sharedB = b.map(() => false);
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const here = best[i * wide + j]!;
    if (a[i] === b[j] && here === best[(i + 1) * wide + j + 1]! + weight(a[i]!)) {
      sharedA[i] = true;
      sharedB[j] = true;
      i += 1;
      j += 1;
    } else if (here === best[(i + 1) * wide + j]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return { likeness, before: changedRuns(a, sharedA), after: changedRuns(b, sharedB) };
}
