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
