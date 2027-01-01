/** How the files of one message share the room that a model has for their texts. */
import { firstChars } from '@goodvibes/contracts';
import { tokensOfText, type TextPart } from '@goodvibes/tools-core';

/** How much of a model's window the texts of one message's files can take: the conversation and the answer need the rest. */
const TEXTS_IN_WINDOW = 0.6;
const USUAL_WINDOW = 128_000;
export const CHARS_PER_TOKEN = 4;

/** In tokens, as is `window`, which is missing when nobody knows it. */
export const roomForTexts = (window = USUAL_WINDOW): number => window * TEXTS_IN_WINDOW;

/** The text of a file, or its beginning. */
export interface FileText {
  readonly text: string;
  readonly isWhole: boolean;
  /** It ends in the middle of its first line. */
  readonly isLineCut: boolean;
  /** How many lines the whole text has, if it was read to its end. */
  readonly lines?: number | undefined;
  /** What the last line says of the whole. */
  readonly remark?: string | undefined;
}

export const asFileText = ({ lines: shown, last, total, isLineCut }: TextPart, lines = total, remark?: string): FileText =>
  // A file without a text counts as one line, and none of its lines is in the part. It can still say at its beginning how it is written.
  ({ text: shown.join('\n'), isWhole: shown.length === 0 || (last === lines && !isLineCut), isLineCut, lines, remark });

function beginningOf({ text, lines, remark }: FileText, maxChars: number): FileText {
  const end = text.lastIndexOf('\n', maxChars);
  const isLineCut = end <= 0;
  return { text: isLineCut ? firstChars(text, maxChars) : text.slice(0, end), isWhole: false, isLineCut, lines, remark };
}

/** What each gets of `room`: the small ones all they want, the others the same. */
export function sharesOf(wanted: readonly number[], room: number): readonly number[] {
  const shares = [...wanted];
  let left = room;
  wanted.map((size, i) => ({ size, i })).sort((a, b) => a.size - b.size).forEach(({ size, i }, before) => {
    const share = Math.min(size, Math.floor(left / (wanted.length - before)));
    shares[i] = share;
    left -= share;
  });
  return shares;
}

/** The texts, the long ones shortened to their beginning, so that all of them fit into `room`. What isn't a text stays as it is. */
export function withinRoom<T>(texts: readonly (FileText | T)[], room: number): readonly (FileText | T)[] {
  const isText = (one: FileText | T): one is FileText => typeof one === 'object' && one !== null && 'isLineCut' in one;
  const tokens = texts.map((one) => (isText(one) ? tokensOfText(one.text) : 0));
  const shares = sharesOf(tokens, room);
  return texts.map((one, i) => (isText(one) && shares[i]! < tokens[i]! ? beginningOf(one, Math.floor(one.text.length * shares[i]! / tokens[i]!)) : one));
}

/** What of a file its beginning is, and from where on `read` gives more. */
export function partShown({ text, isLineCut, lines }: FileText): { readonly shown: string; readonly next: string } {
  const of = lines === undefined ? '' : ` of ${lines}`;
  if (isLineCut) return { shown: `the first ${text.length} characters of line 1${of}`, next: `startLine 1, startColumn ${text.length + 1}` };
  const last = text.split('\n').length;
  return { shown: `lines 1-${last}${of}`, next: `startLine ${last + 1}` };
}
