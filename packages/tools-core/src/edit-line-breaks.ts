/**
 * The line breaks of a file that is edited. One from Windows or an old Mac is looked through as if it had plain ones, because edits are
 * written with those. What is new gets the line breaks of the place it goes to, and every line that was there before keeps its own.
 */

/** What goes into a text instead of what stands from `start` to `end`. */
export interface NewText {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

export interface HowToPutIn {
  /** The line breaks of the new texts are meant as they are. */
  readonly isAsGiven: boolean;
  /** Parts of the file can be in the new texts. Those keep their line breaks in any case. */
  readonly hasParts: boolean;
}

export const withPlainBreaks = (text: string): string => text.replaceAll('\r\n', '\n');

/** Whether most lines of a text end with a single return, as on old Macs. One within the lines of other texts is a sign like any. */
function endsInReturns(text: string): boolean {
  if (!/\r(?!\n)/.test(text)) return false;
  let [returns, others] = [0, 0];
  for (const [found] of text.matchAll(/\r\n?|\n/g)) {
    if (found === '\r') returns += 1;
    else others += 1;
  }
  return returns > others;
}

export class EditedFile {
  /** What to look through. Every place is one in here. */
  readonly text: string;
  readonly hasReturns: boolean;
  /** Where the line breaks are in it that have two characters in the file. */
  private readonly wideBreaks: readonly number[];

  /** `isAsItIs`: the line breaks themselves are what is looked for. */
  constructor(private readonly content: string, isAsItIs: boolean) {
    const wideBreaks: number[] = [];
    if (!isAsItIs) for (let at = content.indexOf('\r\n'); at >= 0; at = content.indexOf('\r\n', at + 2)) wideBreaks.push(at - wideBreaks.length);
    this.wideBreaks = wideBreaks;
    this.hasReturns = endsInReturns(content);
    const text = wideBreaks.length > 0 ? withPlainBreaks(content) : content;
    this.text = this.hasReturns && !isAsItIs ? text.replaceAll('\r', '\n') : text;
  }

  placeInFile(at: number): number {
    let [low, high] = [0, this.wideBreaks.length];
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.wideBreaks[middle]! < at) low = middle + 1;
      else high = middle;
    }
    return at + low;
  }

  /** The file with the new texts in it. */
  with(places: readonly NewText[], { isAsGiven, hasParts }: HowToPutIn): string {
    const { content } = this;
    const areBreaksPlain = !this.hasReturns && !content.includes('\r\n');
    const breakAt = this.breaks();
    const parts: string[] = [];
    let [kept, taken] = [0, 0];
    for (const place of [...places].sort((a, b) => a.start - b.start || a.end - b.end)) {
      const [from, to] = [this.placeInFile(place.start), this.placeInFile(place.end)];
      if (from < taken) throw new Error(`Overlapping edit spans detected: [${from}, ${to}) begins before ${taken}.`);
      taken = to;
      const text = isAsGiven ? place.text : withPlainBreaks(place.text);
      const { start, end, text: put } = areBreaksPlain || (isAsGiven && !hasParts)
        ? { start: from, end: to, text }
        : this.withItsBreaks(from, to, text, isAsGiven ? undefined : breakAt);
      parts.push(content.slice(kept, start), put);
      kept = end;
    }
    parts.push(content.slice(kept));
    return parts.join('');
  }

  /** The line break of the line a place is in, or the last one there is. For one place after the other. */
  private breaks(): (from: number) => string {
    const { content, hasReturns } = this;
    const last = Math.max(content.lastIndexOf('\n'), hasReturns ? content.lastIndexOf('\r') : -1);
    const signs = /[\r\n]/g;
    let next = -1;
    return (from) => {
      if (from <= last && next < from) {
        signs.lastIndex = from;
        next = hasReturns ? signs.exec(content)?.index ?? last : content.indexOf('\n', from);
      }
      const at = from <= last ? next : last;
      if (content[at] === '\r') return content[at + 1] === '\n' ? '\r\n' : '\r';
      return content[at - 1] === '\r' ? '\r\n' : '\n';
    };
  }

  /** Leaves out what stays the same at both ends. Without `breakAt`, only parts of the file get other line breaks than they were given. */
  private withItsBreaks(from: number, to: number, text: string, breakAt: ((from: number) => string) | undefined): NewText {
    const { content, hasReturns } = this;
    if (!text.includes('\n')) return { start: from, end: to, text };
    const isSame = (inFile: number, inText: number): boolean => {
      const [one, other] = [content[inFile], text[inText]];
      return one === other || (hasReturns && one === '\r' && other === '\n');
    };
    let [start, end, first, last] = [from, to, 0, text.length];
    while (breakAt && start < end && first < last) {
      const size = start + 1 < end && content.startsWith('\r\n', start) ? 2 : 1;
      if (!isSame(start + size - 1, first)) break;
      start += size;
      first += 1;
    }
    while (breakAt && start < end && first < last && isSame(end - 1, last - 1)) {
      end -= end - 2 >= start && content.startsWith('\r\n', end - 2) ? 2 : 1;
      last -= 1;
    }
    const lines = text.slice(first, last).split('\n');
    if (lines.length === 1) return { start, end, text: lines.join('') };
    const other = breakAt?.(start) ?? '\n';
    const before = content.slice(from, to);
    // The lines that were there, with the line breaks they had.
    const own = before.includes('\n') || (hasReturns && before.includes('\r')) ? new Map<string, string>() : undefined;
    if (own) {
      let lineStart = 0;
      for (const { 0: lineBreak, index } of before.matchAll(hasReturns ? /\r\n?|\n/g : /\r?\n/g)) {
        own.set(before.slice(lineStart, index), lineBreak);
        lineStart = index + lineBreak.length;
      }
      own.set(before.slice(lineStart), breakAt?.(to) ?? '\n');
    }
    // What the first line has in front that stays the same.
    const front = text.slice(text.lastIndexOf('\n', first - 1) + 1, first);
    const withBreak = (line: string, i: number): string => line + (line.endsWith('\r') ? '\n' : own?.get(i === 0 ? front + line : line) ?? other);
    return { start, end, text: lines.map((line, i) => (i < lines.length - 1 ? withBreak(line, i) : line)).join('') };
  }
}
