/** The place to cut a text at `index`: never between the two halves of one character, such as an emoji. */
export function cutAt(text: string, index: number): number {
  const isBetween = index > 0 && index < text.length
    && (text.charCodeAt(index - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(index) & 0xfc00) === 0xdc00;
  return isBetween ? index - 1 : Math.max(0, index);
}

/** The beginning of a text, for a title, a line or a request that has no room for more. */
export const firstChars = (text: string, maxChars: number): string => text.slice(0, cutAt(text, maxChars));

/** The end of a text. */
export function lastChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  const start = Math.max(0, text.length - maxChars);
  return text.slice(cutAt(text, start) === start ? start : start + 1);
}

/** A title that is too long for its line. */
export function shortTitle(title: string, maxChars: number): string {
  return title.length > maxChars ? `${firstChars(title, maxChars - 1)}…` : title;
}

/**
 * What of a long text goes into one message of at most `most`, and what is left for the next ones. It ends with a
 * paragraph, a line or a word where one ends in its second half. `sizeOf` counts something else than the characters.
 */
export function firstPart(text: string, most: number, sizeOf: (text: string) => number = ({ length }) => length): readonly [part: string, rest: string] {
  if (text.length <= most && sizeOf(text) <= most) return [text, ''];
  let [fits, tooMuch] = [1, Math.min(text.length, most) + 1];
  while (tooMuch - fits > 1) {
    const middle = (fits + tooMuch) >> 1;
    if (sizeOf(text.slice(0, middle)) <= most) fits = middle;
    else tooMuch = middle;
  }
  const room = text.slice(0, cutAt(text, fits) || fits + 1);
  const end = ['\n\n', '\n', ' '].map((gap) => room.lastIndexOf(gap)).find((at) => at > room.length / 2) ?? room.length;
  return [text.slice(0, end).trimEnd(), text.slice(end).replace(/^(?:\n+| )/, '')];
}

/** What a tool gives the agent of a long text from `offset` on. When more follows it says so, and how to go on. */
export function textPiece(
  text: string,
  offset: number,
  maxChars: number,
  goOn: (next: number) => string = (next) => `Go on with offset ${next}.`,
): string {
  const start = cutAt(text, Math.min(offset, text.length));
  const end = cutAt(text, Math.min(start + maxChars, text.length));
  if (start === 0 && end === text.length) return text;
  return `${text.slice(start, end)}\n[Characters ${start}-${end} of ${text.length}.${end < text.length ? ` ${goOn(end)}` : ''}]`;
}
