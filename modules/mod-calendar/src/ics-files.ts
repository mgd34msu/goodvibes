import { randomBytes } from 'node:crypto';

/** A calendar with its files. The files are not kept, so the free memory sets no end: only an answer that never stops is longer. */
export const MAX_ANSWER_BYTES = 4 * 1024 ** 3;

/** The line of an event that holds a file: each ATTACH, and whatever else comes as base64, such as a picture. */
const FILE_LINE_RE = /\n(?:ATTACH(?=[;:])|[A-Z0-9-]+;(?:"[^"\n]*"|[^":\n])*?ENCODING=BASE64(?=[;:]))/gi;
/** It goes on over folded lines. */
const FILE_END_RE = /\n(?![ \t])/g;
/** In an XML answer it also ends with the text of the event. */
const FILE_END_IN_XML_RE = /\n(?![ \t])|<\/|\]\]>/g;
/** So much of a line that is still arriving is held back, to see whether it holds a file. */
const LINE_START_CHARS = 1_000;

function next(pattern: RegExp, text: string, from: number): number {
  pattern.lastIndex = from;
  return pattern.exec(text)?.index ?? -1;
}

/**
 * Takes the files out of iCalendar text that arrives in pieces. A calendar stays as small as its own text that way, whatever
 * is attached to its events.
 */
export class FilesTakenOut {
  /** What only the next piece can tell apart. */
  private held = '';
  private isInFile = false;
  private readonly mark = `X-FILE-${randomBytes(12).toString('hex')}-`;
  private readonly files: string[][] = [];

  /** When they are `kept`, each leaves a line in its place, and `putBack` brings it back. `droppedFromXml` is for an XML answer with events. */
  constructor(private readonly how: 'kept' | 'dropped' | 'droppedFromXml') {}

  /** The next piece without its files. A little of its end can come with the piece after it, or with `end`. */
  take(piece: string): string {
    const text = this.held + piece;
    this.held = '';
    const isKept = this.how === 'kept';
    const rest: string[] = [];
    let at = 0;
    while (at < text.length) {
      if (this.isInFile) {
        const end = next(this.how === 'droppedFromXml' ? FILE_END_IN_XML_RE : FILE_END_RE, text, at);
        // A line end that comes last, or the beginning of what ends the text.
        const open = text.endsWith(']]') ? 2 : /[\n\]<]/.test(text.at(-1)!) ? 1 : 0;
        const isOver = end >= 0 && end < text.length - 1;
        const until = isOver ? end : Math.max(at, text.length - open);
        if (isKept) this.files.at(-1)!.push(text.slice(at, until));
        if (!isOver) {
          this.held = text.slice(until);
          break;
        }
        this.isInFile = false;
        at = until;
        continue;
      }
      const start = next(FILE_LINE_RE, text, at);
      if (start < 0) {
        const line = text.lastIndexOf('\n');
        const until = line >= at && text.length - line <= LINE_START_CHARS ? line : text.length;
        rest.push(text.slice(at, until));
        this.held = text.slice(until);
        break;
      }
      rest.push(text.slice(at, start));
      if (isKept) rest.push(`\n${this.mark}${this.files.push([]) - 1}:`);
      this.isInFile = true;
      at = start + 1;
    }
    return rest.join('');
  }

  /** What is left when nothing more arrives. */
  end(): string {
    const left = this.isInFile ? '' : this.held;
    this.held = '';
    return left;
  }

  /** The text with its files where they were. */
  putBack(text: string): string {
    if (this.files.length === 0) return text;
    return text.replace(new RegExp(`${this.mark}(\\d+):`, 'g'), (_, index: string) => {
      const file = this.files[Number(index)]!.join('');
      return file.endsWith('\r') ? file.slice(0, -1) : file;
    });
  }
}
