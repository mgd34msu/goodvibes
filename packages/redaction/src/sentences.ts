/**
 * Tells a sentence behind a credential's name (`Missing token: check your settings`) from a value. In doubt it is a value:
 * one word less in a log does less harm than a password in it.
 */

/** Words a sentence goes on with there, and that nobody has as a password in front of further words. */
const FIRST_WORDS: ReadonlySet<string> = new Set((
  'check see use set please try make run add get create provide enter type pass supply specify configure choose select generate regenerate replace '
  + 'remove renew refresh rotate visit open go log sign read copy paste ask contact retry reload restart verify ensure confirm call wait sorry '
  + 'expected expect expecting got received found must should may might can cannot could would will is are was were be been has have had does do did '
  + 'isn\'t aren\'t wasn\'t can\'t couldn\'t won\'t doesn\'t don\'t didn\'t hasn\'t haven\'t shouldn\'t mustn\'t '
  + 'not no none never only also already still now currently the a an this that these those your you we they it its it\'s i there '
  + 'if when while because since after before until unless for from in on at to of by with without as and or but either neither both all any every each '
  + 'some one more less too very such missing invalid expired required optional unknown unexpected unsupported wrong incorrect empty blank failed failure '
  + 'error denied refused rejected unauthorized forbidden bad malformed revoked disabled enabled unable nothing something what which who how why where '
  + 'looks seems needs need requires contains starts ends exceeds belongs stored saved loaded used created updated deleted changed issued granted '
  + 'accepted valid instead'
).split(' '));

/** Words that follow a verb and never a value: `regenerate the key`, `renew it`. */
const OBJECT_WORDS: ReadonlySet<string> = new Set(
  'the a an your you my our its their it them this that these those any all every each whether if how again yourself'.split(' '),
);

/** `Missing token: ...`, `No valid API key: ...`: nothing is there, so what follows says why. */
const NOTHING_THERE_RE = /(?<![\w-])(?:missing|no|without|empty|absent|unset|lacks)[ \t]+(?:[\w-]+[ \t]+){0,2}$/i;

const FIRST_WORD_RE = /(\p{L}[\p{L}'’]{0,23}),?[ ]{1,2}(?=\S)/uy;
const NEXT_WORD_RE = /["'(]?([\p{L}\p{N}][^\s=]{0,60})(?=\s|$|["'])/uy;

/** `nameStart` is where the name in front of the text begins, when there is one. */
export function startsSentence(text: string, at: number, nameStart?: number): boolean {
  FIRST_WORD_RE.lastIndex = at;
  const first = FIRST_WORD_RE.exec(text)?.[1];
  if (first === undefined) return false;
  NEXT_WORD_RE.lastIndex = FIRST_WORD_RE.lastIndex;
  const next = NEXT_WORD_RE.exec(text)?.[1];
  // `password: swordfish user: dan`
  if (next === undefined || next.endsWith(':')) return false;
  const plain = (word: string): string => word.toLowerCase().replaceAll('’', '\'').replace(/[.,;!?)"']+$/, '');
  if (FIRST_WORDS.has(plain(first)) || OBJECT_WORDS.has(plain(next))) return true;
  return nameStart !== undefined && /^\p{L}+$/u.test(plain(next)) && NOTHING_THERE_RE.test(text.slice(Math.max(0, nameStart - 60), nameStart));
}
