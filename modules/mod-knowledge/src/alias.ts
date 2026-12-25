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

/** Whether a sign belongs to a name, such as the ones of "C++". A slug leaves it out and is then the name of something else. */
export function hasSignInName(value: string): boolean {
  return /[-+#*%\p{Sc}]/u.test(normalizeAlias(value));
}
