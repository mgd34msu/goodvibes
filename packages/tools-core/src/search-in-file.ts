/** Searching a file of any size without another program, with lines of any length. */
import { isUtf8 } from 'node:buffer';
import { beforeIn, compileSearchPattern, isInSet, newLinesIn, Pace, PatternScan, type NeededText, type SearchPattern } from '@goodvibes/sandbox';
import { characterStart, contentAt, type Content } from './file-content.ts';
import { decodeFileText, encodeFileText, sizeInFile, type FileEncoding } from './file-text.ts';
import { MOST_FOUND_BYTES, type Place } from './text-search.ts';

/** So much of a file is searched at once. */
const PIECE = 1024 * 1024;
/** A file with a zero byte so near its beginning holds no text. */
export const TOLD_BY_BYTES = 64 * 1024;
const LINE_FEED = 0x0a;
const NOTHING: Buffer = Buffer.alloc(0);

/** Takes in what is found in a file. */
export interface Places {
  /** Counts one more, and says whether it is of use where it is. */
  add(): boolean;
  keep(place: Place): void;
}

/** Everything else goes on during a search, and it can be stopped. */
export interface SearchPace {
  readonly isDue: () => boolean;
  readonly rest: () => Promise<void>;
}

export function searchPace(signal: AbortSignal): SearchPace {
  const pace = new Pace();
  return {
    isDue: () => pace.isDue(),
    rest: async () => {
      signal.throwIfAborted();
      await pace.rest();
    },
  };
}

/** What is searched for, in one file after the other. */
export interface Wanted {
  searchIn(content: Content, places: Places, pace: SearchPace): Promise<void>;
  /** Of a pattern: whether it can find letters that files older than UTF-8 have with other bytes. */
  readonly fitsOldLetters?: boolean | undefined;
}

export async function searchFile(fd: number, wanted: Wanted, places: Places, pace: SearchPace): Promise<void> {
  const content = contentAt(fd);
  if ((await content(0, PIECE)).subarray(0, TOLD_BY_BYTES).includes(0)) return;
  await wanted.searchIn(content, places, pace);
}

/** A text as it is in files, and in older ones with one byte for each letter if that is something else. */
export function bytesOf(text: string): { readonly inUtf8: Buffer; readonly inOneByteEach?: Buffer | undefined } {
  const inUtf8 = Buffer.from(text);
  const encoded = encodeFileText(text, 'windows-1252');
  return { inUtf8, inOneByteEach: encoded.ok && !encoded.bytes.equals(inUtf8) ? encoded.bytes : undefined };
}

export function wantedText(text: string): Wanted {
  const { inUtf8, inOneByteEach } = bytesOf(text);
  return {
    async searchIn(content, places, pace) {
      let [line, lineStart] = [1, 0];
      /** The end of the piece before, when the text can begin in it. */
      let led = NOTHING;
      for (let at = 0; ;) {
        const more = await content(at, PIECE);
        const isEnd = more.length < PIECE;
        const piece = isEnd ? more : more.subarray(0, characterStart(more, more.length - 1));
        const isOld = inOneByteEach !== undefined && !isUtf8(piece) && ['latin1', 'windows-1252'].includes(decodeFileText(piece).encoding);
        const needle = isOld && inOneByteEach ? inOneByteEach : inUtf8;
        const bytes = led.length > 0 ? Buffer.concat([led, piece]) : piece;
        const start = at - led.length;
        let passed = 0;
        const passTo = (to: number): void => {
          const newLines = newLinesIn(bytes.subarray(passed, to));
          if (newLines > 0) lineStart = start + bytes.lastIndexOf(LINE_FEED, to - 1) + 1;
          line += newLines;
          passed = to;
        };
        for (let from = bytes.indexOf(needle); from >= 0; from = bytes.indexOf(needle, from + needle.length)) {
          if (places.add()) {
            passTo(from);
            places.keep({ line, at: start + from, before: start + from - lineStart, found: needle.length > MOST_FOUND_BYTES ? undefined : needle.toString('latin1') });
          }
          passTo(from + needle.length);
          if (pace.isDue()) await pace.rest();
        }
        if (isEnd) return;
        passTo(Math.max(passed, bytes.length - inUtf8.length + 1));
        led = Buffer.from(bytes.subarray(passed));
        at += piece.length;
        if (pace.isDue()) await pace.rest();
      }
    },
  };
}

/** Where a text goes on that has to be in each place, from a character on. */
type NextNeeded = (text: string, from: number) => number;

const inPattern = (character: string): string => (/[a-z\d]/i.test(character) ? character : `\\u{${character.codePointAt(0)!.toString(16)}}`);

function lookFor(needed: readonly NeededText[]): { readonly next: NextNeeded; readonly bytes?: Buffer | undefined } {
  const [first = [], ...others] = needed;
  if (others.length === 0 && first.every((forms) => forms.length === 1)) {
    const text = first.map(([form = '']) => form).join('');
    return { next: (all, from) => all.indexOf(text, from), bytes: /^[\x00-\x7f]*$/.test(text) ? Buffer.from(text) : undefined };
  }
  const like = new RegExp(needed.map((text) => text.map((forms) => `[${forms.map(inPattern).join('')}]`).join('')).join('|'), 'gu');
  return {
    next: (all, from) => {
      like.lastIndex = from;
      return like.exec(all)?.index ?? -1;
    },
  };
}

/** How many characters are gone through before it is looked whether something else is to have its turn. */
const CHARACTERS_AT_ONCE = 64 * 1024;
/** Each line takes some time, however short it is. */
const FOR_EACH_LINE = 64;

/** What the files that are older than UTF-8 have beside ASCII. */
const OLD_LETTERS = Array.from(decodeFileText(Uint8Array.from({ length: 128 }, (_, i) => 128 + i)).text, (letter) => letter.codePointAt(0)!);

/** Throws with what is wrong with the pattern. */
export function compiledPattern(source: string): SearchPattern {
  try {
    return compileSearchPattern(source);
  } catch (err) {
    throw new Error(`Invalid or unsafe regular expression "${source}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function wantedPattern(source: string): Wanted {
  const { steps, needed } = compiledPattern(source);
  const fitsOldLetters = steps.some((step) => step[0] === 'char' && OLD_LETTERS.some((letter) => isInSet(step[1], letter)));
  return new PatternSearch(new PatternScan(steps), needed && lookFor(needed), fitsOldLetters);
}

/** The byte of a character in a text from a file, which is counted on from the last one that was asked for. */
function bytesIn(text: string, encoding: FileEncoding, at: number): (character: number) => number {
  let [known, byte] = [0, at];
  return (character) => {
    byte += character < known ? -sizeInFile(text.slice(character, known), encoding) : sizeInFile(text.slice(known, character), encoding);
    known = character;
    return byte;
  };
}

const afterEmpty = (text: string, at: number): number => at + ((text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1);

class PatternSearch implements Wanted {
  private passed = 0;

  constructor(private readonly scan: PatternScan, private readonly needed: ReturnType<typeof lookFor> | undefined, readonly fitsOldLetters: boolean) {}

  async searchIn(content: Content, places: Places, pace: SearchPace): Promise<void> {
    for (let [at, line] = [0, 1]; ;) {
      const bytes = await content(at, PIECE);
      if (bytes.length === 0) return;
      const isEnd = bytes.length < PIECE;
      const lines = isEnd ? bytes : bytes.subarray(0, bytes.lastIndexOf(LINE_FEED) + 1);
      if (lines.length > 0) {
        const newLines = newLinesIn(lines);
        await this.inLines(lines, { at, line }, places, pace);
        if (isEnd) return;
        at += lines.length;
        line += newLines;
      } else {
        at = await this.inLongLine(content, { at, line }, places, pace);
        line += 1;
      }
      if (pace.isDue()) await pace.rest();
    }
  }

  private async goOn(characters: number, pace: SearchPace): Promise<void> {
    this.passed += characters;
    if (this.passed < CHARACTERS_AT_ONCE) return;
    this.passed = 0;
    if (pace.isDue()) await pace.rest();
  }

  private async inLines(bytes: Buffer, first: { readonly at: number; readonly line: number }, places: Places, pace: SearchPace): Promise<void> {
    const { scan, needed } = this;
    if (needed?.bytes && !bytes.includes(needed.bytes)) return;
    const { text, encoding } = decodeFileText(bytes);
    const byteOf = bytesIn(text, encoding, first.at);
    let [line, countedTo] = [first.line, 0];
    const lineAt = (start: number): number => {
      for (let feed = text.indexOf('\n', countedTo); feed >= 0 && feed < start; feed = text.indexOf('\n', countedTo)) {
        line += 1;
        countedTo = feed + 1;
      }
      return line;
    };
    for (let start = 0; start < text.length;) {
      if (needed) {
        const next = needed.next(text, start);
        if (next < 0) return;
        start = Math.max(start, text.lastIndexOf('\n', next) + 1);
      }
      const feed = text.indexOf('\n', start);
      const end = feed < 0 ? text.length : feed;
      const last = end > start && text[end - 1] === '\r' ? end - 1 : end;
      let lineStart: number | undefined;
      for (let [from, ended] = [start, -1]; from <= last;) {
        scan.begin(from === start ? 'start' : beforeIn(text, from));
        if (scan.run(text, from, last, 0)) scan.finish(last);
        const { start: begins, end: ends } = scan;
        if (begins < 0) break;
        // Nothing at all doesn't count where something has just ended.
        if ((ends > begins || begins !== ended) && places.add()) {
          lineStart ??= byteOf(start);
          const [at, after] = [byteOf(begins), byteOf(ends)];
          const found = after - at > MOST_FOUND_BYTES ? undefined : bytes.toString('latin1', at - first.at, after - first.at);
          places.keep({ line: lineAt(start), at, before: at - lineStart, found });
        }
        ended = ends;
        from = ends > begins ? ends : afterEmpty(text, ends);
        await this.goOn(ends - begins, pace);
      }
      await this.goOn(end - start + FOR_EACH_LINE, pace);
      start = end + 1;
    }
  }

  /** A line that is longer than what is searched at once. Returns where the next one begins. */
  private async inLongLine(content: Content, { at: lineStart, line }: { readonly at: number; readonly line: number }, places: Places, pace: SearchPace): Promise<number> {
    const { scan } = this;
    /** Where each piece of it begins, and how many characters of the line come before it. */
    const pieces = [{ at: lineStart, passed: 0 }];
    const read = async (index: number): Promise<LinePiece> => {
      const { at, passed } = pieces[index]!;
      const bytes = await content(at, PIECE);
      const feed = bytes.indexOf(LINE_FEED);
      const isLast = feed >= 0 || bytes.length < PIECE;
      let own = isLast ? bytes.subarray(0, feed < 0 ? undefined : feed) : bytes.subarray(0, characterStart(bytes, bytes.length - 1));
      const size = own.length;
      const endsWithReturn = own.at(-1) === 0x0d;
      if (endsWithReturn) own = own.subarray(0, -1);
      const { text, encoding } = decodeFileText(own);
      // The end of a line may come next.
      if (!isLast) pieces[index + 1] ??= { at: at + own.length, passed: passed + text.length };
      return { index, passed, text, isLast, next: at + size + (feed < 0 ? 0 : 1), byteOf: bytesIn(text, encoding, at) };
    };
    let piece = await read(0);
    const goTo = async (character: number): Promise<void> => {
      let index = piece.index;
      while (index > 0 && pieces[index]!.passed > character) index -= 1;
      while ((pieces[index + 1]?.passed ?? Infinity) <= character) index += 1;
      if (index !== piece.index) piece = await read(index);
    };
    for (let [from, ended] = [0, -1]; ;) {
      // The character before says what can begin here.
      await goTo(Math.max(0, from - 1));
      scan.begin(from === 0 ? 'start' : beforeIn(piece.text, from - piece.passed));
      let goesOn = scan.run(piece.text, from - piece.passed, piece.text.length, piece.passed);
      while (goesOn && !piece.isLast) {
        piece = await read(piece.index + 1);
        goesOn = scan.run(piece.text, 0, piece.text.length, piece.passed);
        if (pace.isDue()) await pace.rest();
      }
      // Then this is the last piece.
      const [lineEnd, next] = [piece.passed + piece.text.length, piece.next];
      if (goesOn) scan.finish(lineEnd);
      const { start: begins, end: ends } = scan;
      if (begins < 0) return next;
      if ((ends > begins || begins !== ended) && places.add()) {
        await goTo(ends);
        const after = piece.byteOf(ends - piece.passed);
        await goTo(begins);
        const at = piece.byteOf(begins - piece.passed);
        const found = after - at > MOST_FOUND_BYTES ? undefined : (await content(at, after - at)).toString('latin1');
        places.keep({ line, at, before: at - lineStart, found });
      }
      ended = ends;
      if (ends === begins) {
        if (goesOn && ends >= lineEnd) return next;
        await goTo(ends);
      }
      from = ends > begins ? ends : piece.passed + afterEmpty(piece.text, ends - piece.passed);
      if (pace.isDue()) await pace.rest();
    }
  }
}

interface LinePiece {
  readonly index: number;
  /** How many characters of the line come before it. */
  readonly passed: number;
  readonly text: string;
  readonly isLast: boolean;
  /** Where the next line begins, after the last piece. */
  readonly next: number;
  /** Where a character of its text is in the file. */
  readonly byteOf: (character: number) => number;
}
