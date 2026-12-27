/**
 * The line breaks of a file that is edited. One from Windows is looked through as if it had plain ones, because edits are written with those.
 * What is new gets the line breaks of the place it goes to, and every line that was there before keeps its own.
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

export class EditedFile {
  /** What to look through. Every place is one in here. */
  readonly text: string;
  /** Where the line breaks are in it that have two characters in the file. */
  private readonly wideBreaks: readonly number[];

  /** `isAsItIs`: the line breaks themselves are what is looked for. */
  constructor(private readonly content: string, isAsItIs: boolean) {
    const wideBreaks: number[] = [];
    if (!isAsItIs) for (let at = content.indexOf('\r\n'); at >= 0; at = content.indexOf('\r\n', at + 2)) wideBreaks.push(at - wideBreaks.length);
    this.wideBreaks = wideBreaks;
    this.text = wideBreaks.length > 0 ? withPlainBreaks(content) : content;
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
    const areBreaksPlain = !content.includes('\r\n');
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
    const { content } = this;
    const last = content.lastIndexOf('\n');
    let next = -1;
    return (from) => {
      if (from <= last && next < from) next = content.indexOf('\n', from);
      const at = from <= last ? next : last;
      return content[at - 1] === '\r' ? '\r\n' : '\n';
    };
  }

  /** Leaves out what stays the same at both ends. Without `breakAt`, only parts of the file get other line breaks than they were given. */
  private withItsBreaks(from: number, to: number, text: string, breakAt: ((from: number) => string) | undefined): NewText {
    const { content } = this;
    if (!text.includes('\n')) return { start: from, end: to, text };
    let [start, end, first, last] = [from, to, 0, text.length];
    while (breakAt && start < end && first < last) {
      const size = start + 1 < end && content.startsWith('\r\n', start) ? 2 : 1;
      if (content.charCodeAt(start + size - 1) !== text.charCodeAt(first)) break;
      start += size;
      first += 1;
    }
    while (breakAt && start < end && first < last && content.charCodeAt(end - 1) === text.charCodeAt(last - 1)) {
      end -= end - 2 >= start && content.startsWith('\r\n', end - 2) ? 2 : 1;
      last -= 1;
    }
    const lines = text.slice(first, last).split('\n');
    if (lines.length === 1) return { start, end, text: lines.join('') };
    const other = breakAt?.(start) ?? '\n';
    const before = content.slice(from, to);
    // The lines that were there, with the line breaks they had.
    const own = before.includes('\n') ? new Map<string, string>() : undefined;
    if (own) {
      const linesBefore = before.split('\n');
      const lastLine = linesBefore.pop() ?? '';
      for (const line of linesBefore) {
        if (line.endsWith('\r')) own.set(line.slice(0, -1), '\r\n');
        else own.set(line, '\n');
      }
      own.set(lastLine, breakAt?.(to) ?? '\n');
    }
    const withBreak = (line: string): string => line + (line.endsWith('\r') ? '\n' : own?.get(line) ?? other);
    return { start, end, text: lines.map((line, i) => (i < lines.length - 1 ? withBreak(line) : line)).join('') };
  }
}
