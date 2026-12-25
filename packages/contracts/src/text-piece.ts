/** The place to cut a text at `index`: never between the two halves of one character. */
function cutAt(text: string, index: number): number {
  return /^[\ud800-\udbff][\udc00-\udfff]/.test(text.slice(Math.max(0, index - 1), index + 1)) ? index - 1 : index;
}

/** A title that is too long for its line. */
export function shortTitle(title: string, maxChars: number): string {
  return title.length > maxChars ? `${title.slice(0, cutAt(title, maxChars - 1))}…` : title;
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
