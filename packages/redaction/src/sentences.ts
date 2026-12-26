import { hasRarePairs, standsOutAsSecret } from './credential-names.ts';
import type { Interval } from './spans.ts';
import { isLetter, type TextScan } from './text-scan.ts';

/**
 * Tells a sentence behind a credential's name (`Missing token: check your settings`) from a value. In doubt it is a value:
 * a command that holds one is not shown to a model. A log takes it for one in any case (`log-values.ts`).
 */

function wordSet(words: string): ReadonlySet<string> {
  return new Set(words.split(' '));
}

/** Words a sentence goes on with there: what to do, */
const VERBS = wordSet(
  'check see use set please try make run add get create provide enter type pass supply specify configure choose select generate regenerate replace '
  + 'remove renew refresh rotate visit open go log sign read copy paste ask contact retry reload restart verify ensure confirm call wait',
);
/** how it stands, */
const STATES = wordSet(
  'expected expect expecting got received found must should may might can cannot could would will is are was were be been has have had does do did '
  + 'isn\'t aren\'t wasn\'t can\'t couldn\'t won\'t doesn\'t don\'t didn\'t hasn\'t haven\'t shouldn\'t mustn\'t sorry too '
  + 'missing invalid expired required optional unknown unexpected unsupported wrong incorrect empty blank failed failure '
  + 'error denied refused rejected unauthorized forbidden bad malformed revoked disabled enabled unable '
  + 'looks seems needs need requires contains starts ends exceeds belongs stored saved loaded used created updated deleted changed issued granted '
  + 'accepted valid instead',
);
/** and the small words any sentence may begin with. */
const SMALL_WORDS = wordSet(
  'not no none never only also already still now currently the a an this that these those your you we they it its it\'s i there '
  + 'if when while because since after before until unless for from in on at to of by with without as and or but either neither both all any every each '
  + 'some one more less very such nothing something what which who how why where',
);

/** `must`, `cannot`, `does`: another verb follows. */
const HELPING_RE = /^(?:must|should|may|might|can|cannot|could|would|will|do|does|did|(?:is|are|was|were|ca|could|wo|does|do|did|has|have|should|must)n't)$/;
const VERBS_BEHIND = wordSet(
  'be been have not only also never contain match start begin end include use differ exist equal exceed consist meet satisfy expire work find change reach '
  + 'stay fit hold apply help look matter',
);
/** `is`, `was`, `has`: a state follows, or one of these. */
const BEING_RE = /^(?:is|are|was|were|has|have|had|looks|seems|got)$/;
const BEHIND_BEING = wordSet(
  'set given known correct allowed supported provided specified supplied encrypted hashed reset shown ready right sensitive case sent entered typed',
);
/** What a sentence goes on with behind `expired` or `too`, besides small words. */
const BEHIND_STATES = wordSet('match matches short long weak common simple old new many few least most characters exactly between longer shorter again yet sign log about');

/** Words that follow a verb and never a value: `regenerate the key`, `renew it`. */
const OBJECT_WORDS = wordSet('the a an your you my our its their it them this that these those any all every each whether if how again yourself');

const BEFORE_NAME = (words: string): RegExp => new RegExp(`(?<![\\w-])(?:${words})[ \\t]+(?:[\\w-]+[ \\t]+){0,2}$`, 'i');
/** `Missing token: ...`, `No valid API key: ...`: nothing is there, so what follows says why. */
const NOTHING_THERE_RE = BEFORE_NAME('missing|no|without|empty|absent|unset|lacks');
const REFUSED_RE = BEFORE_NAME('invalid|incorrect|wrong|bad|expired|unknown|rejected|unsupported|weak');

const FIRST_WORD_RE = /(\p{L}[\p{L}'’]{0,23}),?[ ]{1,2}(?=\S)/uy;
const NEXT_WORD_RE = /(?:\\?["'`]|[($<])?([\p{L}\p{N}](?:(?!\\[nr"'])[^\s=]){0,60})(?=\s|$|["']|\\[nr"'])/uy;

function plain(word: string): string {
  return word.toLowerCase().replaceAll('’', '\'').replace(/[.,;!?)"']+$/, '');
}

function isBeforeName(re: RegExp, text: string, nameStart: number | undefined): boolean {
  return nameStart !== undefined && re.test(text.slice(Math.max(0, nameStart - 60), nameStart));
}

interface Beginning {
  readonly first: string;
  readonly next: string;
  /** Where the first word ends. */
  readonly end: number;
}

/** The first two words of a sentence. `nameStart` is where the name in front of the text begins, when there is one. */
function readBeginning(text: string, at: number, nameStart: number | undefined): Beginning | undefined {
  FIRST_WORD_RE.lastIndex = at;
  const firstWord = FIRST_WORD_RE.exec(text)?.[1];
  if (firstWord === undefined) return undefined;
  NEXT_WORD_RE.lastIndex = FIRST_WORD_RE.lastIndex;
  const nextWord = NEXT_WORD_RE.exec(text)?.[1];
  // `password: swordfish user: dan`
  if (nextWord === undefined || nextWord.endsWith(':')) return undefined;
  const [first, next] = [plain(firstWord), plain(nextWord)];
  const isSentence = STATES.has(first) || VERBS.has(first) || SMALL_WORDS.has(first) || OBJECT_WORDS.has(next)
    || (/^\p{L}+$/u.test(next) && isBeforeName(NOTHING_THERE_RE, text, nameStart));
  return isSentence ? { first, next, end: at + firstWord.length } : undefined;
}

export function startsSentence(text: string, at: number): boolean {
  return readBeginning(text, at, undefined) !== undefined;
}

/** What people make up themselves, often out of ordinary words: `passphrase: the quick brown fox`. */
export function isMadeUpName(name: string): boolean {
  return /pass|pwd|secret$/i.test(name);
}

/** Words of messages about a password, and hardly of a password made of words. */
const TELLING_RE = new RegExp(`(?<![\\w-])(?:${[
  'must|cannot|can[\'’]t|couldn[\'’]t|required?|requires|missing|invalid|incorrect|wrong|expired?|expires|expected|blank|unset|null|optional|mandatory|please',
  'characters?|chars|letters?|digits?|uppercase|lowercase|length|match(?:es)?|contain(?:s|ing)?|at least|too (?:short|long|weak|common|simple|old|many)',
  'settings?|config(?:uration)?|configured|docs?|documentation|readme|manual|administrator|admin|vault|keychain|environment|env|variables?|files?|fields?',
  'prompt|portal|account|log ?in|sign(?:ed)? ?in|server|provider|database|request|header|input|parameter|argument|option|credentials?|passwords?|passphrases?',
  'provided|specified|supplied|encrypted|hashed|reset|denied|refused|rejected|failed|unsupported|malformed|revoked|disabled|supported|allowed|accepted',
  'needed|empty|try again|see (?:above|below)|not (?:yet )?(?:set|found|given|used|known|stored|saved|there|valid|correct|shown)',
].join('|')})(?![\\w-])`, 'i');

/** Whether words behind the name of a password speak about it, and are not the password. */
function isAboutPassword(text: string, { first, next, end }: Beginning, sentence: string, nameStart: number, at: number): boolean {
  if (isBeforeName(NOTHING_THERE_RE, text, nameStart)) return true;
  if (isBeforeName(REFUSED_RE, text, nameStart)) return TELLING_RE.test(sentence);
  if (first === 'please') return VERBS.has(next);
  const isFirm = STATES.has(first) ? goesOnLikeSentence(first, next, text[end] === ',') : VERBS.has(first) && OBJECT_WORDS.has(next);
  return isFirm && TELLING_RE.test(first === 'too' ? sentence : sentence.slice(end - at));
}

/** `must be 8 characters long` and `expired, sign in again`, but not `must sandbox pure` and `wrong textalign account`. */
function goesOnLikeSentence(first: string, next: string, hasComma: boolean): boolean {
  if (HELPING_RE.test(first)) return VERBS_BEHIND.has(next) || VERBS.has(next);
  return hasComma || SMALL_WORDS.has(next) || BEHIND_STATES.has(next) || (BEING_RE.test(first) && (STATES.has(next) || BEHIND_BEING.has(next)));
}

/** Says what the password is: `use swordfish`, `set to "open sesame"`. */
const GIVEN_RE = /(?:^|\s)(?:use|try|enter|type|(?:^|it |one |value |password )is(?: now)?|(?:set|changed|reset|equal|defaults)(?: it)?(?: back)? to)\s+(\\?["'`]?)([^\s"'`\\]+)/gi;
const PLAIN_OBJECTS_RE =
  /^(?:[$%<{[(-].*|[A-Z][A-Z\d]*(?:_[A-Z\d]+)+|[\w+.-]+:\/\/.*|[~.]{0,2}\/.*|\d{1,3}|another|different|new|same|stronger|longer|shorter|better|fewer|symbols?|numbers?|words?|spaces?|yes|here|up|out|with|less|off|being|then|once|later)$/;

/** From here on nothing is read, so that a long line costs no more than a short one. */
const MAX_SENTENCE_CHARS = 400;
/** The value may stand on the next line: `use the following:`. */
const GOES_ON_RE = /(?::|\b(?:below|following)\b[^\n]*)(?:\s|\\[nr]|\\?["'])*$/i;
/** In quotes the end of a line is written `\n`. */
const WORD_RE = /\\[nrt]|(?:(?!\\[nrt])\S)+/g;

/** What may end a sentence: a quote, the end of the line, or the next command. */
const MAY_END_RE = /["'\r\n]|\\[^]|&&(?=\s|$)|\|\|(?=\s|$)/g;

/** The end of the line, or of the quotes the text stands in. */
export function sentenceEnd(scan: TextScan, nameStart: number, at: number): number {
  const { text } = scan;
  const quotes = ['"', '\'', '\\"'].filter((quote) => scan.isInQuotes(quote, nameStart));
  const part = text.slice(at, at + MAX_SENTENCE_CHARS);
  for (const { 0: sign, index } of part.matchAll(MAY_END_RE)) {
    if (sign === '&&' || sign === '||') {
      if (part[index - 1] === ' ') return at + index;
      continue;
    }
    const isQuote = quotes.includes(sign) && !(sign === '\'' && isLetter(part[index - 1]) && isLetter(part[index + 1]));
    const isLineEnd = sign === '\n' || sign === '\r' || (quotes.length > 0 && /^\\[nr]$/.test(sign));
    if ((isQuote || isLineEnd) && !GOES_ON_RE.test(part.slice(0, index))) return at + index;
  }
  return at + part.length;
}

/** Every word that `standsOutAsSecret` has one of these or rare pairs of letters; most sentences have none, and are read no further. */
const MAY_STAND_OUT_RE = /[\d!@#$%^&*?+=~]|[A-Za-z][A-Z]|[b-df-hj-np-tv-xzB-DF-HJ-NP-TV-XZ]{6}|[A-Za-z]{25}/;

/** The passwords and keys that stand in a sentence nevertheless: `use Xq7vLm2p for the server`. */
export function* valuesIn(sentence: string, isMadeUp: boolean): Generator<Interval> {
  for (const { 0: raw, index } of MAY_STAND_OUT_RE.test(sentence) || hasRarePairs(sentence) ? sentence.matchAll(WORD_RE) : []) {
    const lead = /^(?:\\?["'`]|[([{<*])*/.exec(raw)![0].length;
    const word = raw.slice(lead).replace(/(?:\\?["'`]|[)\]}>.,;:*])+$/, '');
    if (standsOutAsSecret(word)) yield { start: index + lead, end: index + lead + word.length };
  }
  if (!isMadeUp) return;
  for (const match of sentence.matchAll(GIVEN_RE)) {
    const quote = match[1]!;
    const first = match[2]!;
    const start = match.index + match[0].length - first.length;
    if (quote !== '') {
      const close = sentence.indexOf(quote, start);
      yield { start, end: close === -1 ? sentence.length : close };
      continue;
    }
    const word = first.replace(/[)\]}>.,;:!?*]+$/, '');
    const known = plain(word);
    if (word === '' || VERBS.has(known) || STATES.has(known) || SMALL_WORDS.has(known) || OBJECT_WORDS.has(known)) continue;
    if (!PLAIN_OBJECTS_RE.test(word) && !TELLING_RE.test(word)) yield { start, end: start + word.length };
  }
}

/** What stands behind a name up to `end`, for a log. */
export interface Talk {
  readonly isSentence: boolean;
  /** Whether it speaks about a password. Where the first word may be code, a word of such messages is enough. */
  isAboutPassword(mayBeCode: boolean): boolean;
}

export function readTalk(text: string, nameStart: number, at: number, end: number): Talk {
  const beginning = readBeginning(text, at, nameStart);
  return {
    isSentence: beginning !== undefined,
    isAboutPassword(mayBeCode) {
      const sentence = text.slice(at, end);
      return mayBeCode ? TELLING_RE.test(sentence) : beginning !== undefined && isAboutPassword(text, beginning, sentence, nameStart, at);
    },
  };
}

export interface Sentence {
  /** Where in the text a password or key stands in it. */
  readonly value: Interval | undefined;
}

/** The sentence that stands from `at` on behind `name`, or `undefined` when a value stands there. */
export function readSentence(scan: TextScan, name: string, nameStart: number, at: number): Sentence | undefined {
  const { text } = scan;
  const beginning = readBeginning(text, at, nameStart);
  if (beginning === undefined) return undefined;
  const sentence = text.slice(at, sentenceEnd(scan, nameStart, at));
  const isMadeUp = isMadeUpName(name);
  const [value] = valuesIn(sentence, isMadeUp);
  if (value) return { value: { start: at + value.start, end: at + value.end } };
  return isMadeUp && !isAboutPassword(text, beginning, sentence, nameStart, at) ? undefined : { value: undefined };
}
