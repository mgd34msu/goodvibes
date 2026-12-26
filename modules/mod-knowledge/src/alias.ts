/**
 * The words of a name: letters and digits of any language with their accents, currency signs, and the signs that stand right
 * behind a letter or digit and belong to it, as in C++, C#, A*, O- and 100%.
 */
const WORDS = /(?:[\p{L}\p{N}]\p{M}*|\p{Sc}|(?<=[\p{L}\p{M}\p{N}+])\+|(?<=[\p{L}\p{M}\p{N}])[-#*%]+(?![-#*%\p{L}\p{N}]))+/gu;

/** What makes two names the same: their words, not capitals, spaces, punctuation or pictures. A name without a word counts as it is written. */
export function normalizeAlias(value: string): string {
  const name = value.normalize('NFC').toLowerCase();
  return name.match(WORDS)?.join(' ') ?? name.replace(/[\uFE0E\uFE0F]/gu, '').trim().replace(/\s+/g, ' ');
}

const SIGNS = /[-+#*%\p{Sc}]/gu;

/** Whether a sign belongs to a name, such as the ones of "C++". A slug leaves it out and is then the name of something else. */
export function hasSignInName(value: string): boolean {
  return normalizeAlias(value).search(SIGNS) >= 0;
}

/**
 * Whether two names (as `normalizeAlias` gives them) are the same but for signs that one of them leaves out: "100 coverage"
 * and "100% coverage". Different signs make different names, and so does any sign behind a single letter: C, C++ and C#.
 */
export function isSameWithoutSigns(a: string, b: string): boolean {
  // "100 €" is written "100€" too.
  const wordsOf = (name: string): string[] => name.replace(/ (?=\p{Sc}(?: |$))/gu, '').split(' ');
  const [wordsOfA, wordsOfB] = [wordsOf(a), wordsOf(b)];
  return wordsOfA.length === wordsOfB.length && wordsOfA.every((word, i) => {
    const other = wordsOfB[i]!;
    if (word === other) return true;
    const [bare, otherBare] = [word.replace(SIGNS, ''), other.replace(SIGNS, '')];
    if (bare !== otherBare || /^\p{L}?\p{M}*$/u.test(bare)) return false;
    const [signs, otherSigns] = [word.match(SIGNS)?.join(''), other.match(SIGNS)?.join('')];
    return !signs || !otherSigns || signs === otherSigns;
  });
}
