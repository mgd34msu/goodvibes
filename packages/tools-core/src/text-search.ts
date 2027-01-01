/**
 * What a search finds in files of any size. Of all files it is counted how often the text is in them, but only the lines
 * that one answer has room for are read, and of a very long line only what is around the text.
 */
import { isUtf8 } from 'node:buffer';
import { closeSync } from 'node:fs';
import { firstChars, lastChars } from '@goodvibes/contracts';
import { newLinesIn, openInPlace, wholeCharacters } from '@goodvibes/sandbox';
import { characterStart, contentAt } from './file-content.ts';
import { readableFileText } from './file-text.ts';

/** Where the text was found. Bytes are those of the file as UTF-8, without a mark at its beginning. */
export interface Place {
  /** From 1 on. */
  readonly line: number;
  /** The byte in the file. */
  readonly at: number;
  /** How many bytes of its line are before it. */
  readonly before: number;
  /** The bytes that were found, one letter for each, unless they are too many. */
  readonly found?: string | undefined;
}

export interface SearchedFile {
  /** Which of the folders that are searched it is in, counted from 0, and where. */
  readonly folder: number;
  readonly path: string;
  /** How often the text is in it. */
  count: number;
  /** The first of the places, as many as can be of use. */
  readonly places: Place[];
  /** So many lines have a place after the first `offset` ones. */
  linesAfter: number;
  /** It was not searched to its end. */
  isCut?: boolean;
}

/** Which part of what is found is wanted. */
export interface ResultRange {
  /** So many places are left out. */
  readonly offset: number;
  /** How many lines there is room for, or parts of long ones. */
  readonly maxResults: number;
}

/** A line with the text in it, or the part of a long line around the text. */
export interface FoundLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
  /** The character of a long line at which the text begins, from 1 on. */
  readonly character?: number | undefined;
}

interface OtherPlaces {
  readonly path: string;
  readonly count: number;
  readonly isCut?: boolean | undefined;
}

export interface SearchResult {
  readonly lines: readonly FoundLine[];
  /** How many places there are in the files that were searched. */
  readonly total: number;
  readonly fileCount: number;
  /** The first place that is not among `lines`; `total` when none is missing. */
  readonly next: number;
  /** The files with the places from `next` on, the first few of them, and how many places these are, or are at least. */
  readonly others: ReadonlyArray<OtherPlaces>;
  readonly otherFileCount: number;
  /** Files that no longer have at one of these places what was found there. */
  readonly changed: readonly string[];
}

const MANY_PLACES = 50_000;
export const NAMED_OTHERS = 10;

const inOrder = (a: SearchedFile, b: SearchedFile): number => a.folder - b.folder || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

/** On how many lines these places are. */
function linesOf(places: readonly Place[], first: number): number {
  let [lines, last] = [0, 0];
  for (let i = Math.max(0, first); i < places.length; i += 1) {
    if (places[i]!.line !== last) lines += 1;
    last = places[i]!.line;
  }
  return lines;
}

export class Found {
  private readonly files: SearchedFile[] = [];
  private count = 0;
  /** From this file on none can be among the results any more, as there is enough before it. */
  private end: SearchedFile | undefined;
  private kept = 0;
  private dropAt = MANY_PLACES;
  /** Of the files that were searched one after the other: how many places they have, and lines with those that are wanted. */
  private passed = 0;
  private lines = 0;

  constructor(private readonly range: ResultRange) {}

  /** How many places there are up to now. */
  get total(): number {
    return this.count;
  }

  file(folder: number, path: string): SearchedFile {
    const file: SearchedFile = { folder, path, count: 0, places: [], linesAfter: 0 };
    this.files.push(file);
    return file;
  }

  /** The files of a folder that have the text in them. */
  pathsIn(folder: number): ReadonlySet<string> {
    return new Set(this.files.filter((file) => file.folder === folder && file.count > 0).map((file) => file.path));
  }

  add(file: SearchedFile, count: number): void {
    file.count += count;
    this.count += count;
  }

  /** As if nothing had been found in this file. */
  forget(file: SearchedFile): void {
    this.add(file, -file.count);
    file.places.length = 0;
    file.linesAfter = 0;
  }

  /** For files that are searched in the order of their paths, each up to its `close`: whether there is enough with this one. */
  hasEnough(file?: SearchedFile): boolean {
    if (this.end || !file) return this.end !== undefined;
    return !this.wants(file) || this.lines + linesOf(file.places, this.range.offset - this.passed) > this.range.maxResults;
  }

  close(file: SearchedFile): void {
    if (file.count === 0) {
      this.files.pop();
      return;
    }
    if (this.hasEnough(file)) this.end ??= file;
    this.lines += linesOf(file.places, this.range.offset - this.passed);
    this.passed += file.count;
  }

  /** Whether more places of a file can be of use. Those that can't are only counted. */
  wants(file: SearchedFile): boolean {
    const { offset, maxResults } = this.range;
    return file.linesAfter <= maxResults && file.places.length < offset + maxResults * SHORT_LINE && (this.end === undefined || inOrder(file, this.end) < 0);
  }

  keep(file: SearchedFile, place: Place): void {
    const last = file.places.at(-1);
    const after = file.places.push(place) - this.range.offset;
    if (after === 1 || (after > 1 && last?.line !== place.line)) file.linesAfter += 1;
    this.kept += 1;
    if (this.kept >= this.dropAt) this.drop();
  }

  private drop(): void {
    let [passed, lines, kept] = [0, 0, 0];
    let end: SearchedFile | undefined;
    for (const file of this.files.sort(inOrder)) {
      if (lines > this.range.maxResults) {
        end ??= file;
        file.places.length = 0;
        continue;
      }
      lines += linesOf(file.places, this.range.offset - passed);
      passed += file.count;
      kept += file.places.length;
    }
    this.end = end ?? this.end;
    this.kept = kept;
    this.dropAt = Math.max(MANY_PLACES, kept * 2);
  }

  async result(realPathOf: (file: SearchedFile) => string, shownAs: (file: SearchedFile) => string): Promise<SearchResult> {
    const { offset, maxResults } = this.range;
    const files = this.files.filter((file) => file.count > 0).sort(inOrder);
    const lines: FoundLine[] = [];
    const others: OtherPlaces[] = [];
    const changed: string[] = [];
    let [total, otherFileCount] = [0, 0];
    let next: number | undefined;
    for (const file of files) {
      let used = Math.min(Math.max(0, offset - total), file.count);
      if (used < file.count && lines.length < maxResults) {
        const shown = await linesAround(realPathOf(file), file.places.slice(used), maxResults - lines.length);
        for (const line of shown.lines) lines.push({ ...line, path: shownAs(file) });
        if (shown.isChanged) changed.push(shownAs(file));
        used += shown.used;
      }
      if (used < file.count) {
        next ??= total + used;
        otherFileCount += 1;
        if (others.length < NAMED_OTHERS) others.push({ path: shownAs(file), count: file.count - used, isCut: file.isCut });
      }
      total += file.count;
    }
    return { lines, total, fileCount: files.length, next: next ?? total, others, otherFileCount, changed };
  }
}

/** A line up to this length is shown whole. */
export const SHORT_LINE = 500;
export const SHOWN_BEFORE = 150;
/** No character takes more bytes. */
const CHARACTER = 4;
const LINE_FEED = 0x0a;
const LARGE_PIECE = 1024 * 1024;

type LineInFile = Omit<FoundLine, 'path'>;

interface Around {
  readonly lines: readonly LineInFile[];
  /** How many of the places are in that, with those where something else is by now. */
  readonly used: number;
  readonly isChanged: boolean;
}

/** The lines at these places, or what is around them in long ones. */
async function linesAround(realPath: string, places: readonly Place[], maxResults: number): Promise<Around> {
  const lines: LineInFile[] = [];
  let [used, isChanged] = [0, false];
  let fd: number;
  try {
    fd = openInPlace(realPath);
  } catch {
    // Gone meanwhile, or something else is there.
    return { lines, used: places.length, isChanged: true };
  }
  try {
    const content = contentAt(fd);
    /** How many characters of a long line are before a byte in it. */
    let counted = { line: 0, at: 0, characters: 0 };
    while (used < places.length && lines.length < maxResults) {
      const { line, at, before, found } = places[used]!;
      if (found !== undefined && (await content(at, found.length)).toString('latin1') !== found) {
        isChanged = true;
        used += 1;
        continue;
      }
      const lineStart = at - before;
      const begun = await content(lineStart, SHORT_LINE * CHARACTER + 2);
      const feed = begun.indexOf(LINE_FEED);
      if (feed >= 0 || begun.length < SHORT_LINE * CHARACTER + 2) {
        const text = readableFileText(feed < 0 ? begun : begun.subarray(0, feed)).replace(/\r$/, '');
        if (text.length <= SHORT_LINE) {
          lines.push({ line, text });
          while (used < places.length && places[used]!.line === line) used += 1;
          continue;
        }
      }
      if (counted.line !== line) counted = { line, at: lineStart, characters: 0 };
      while (counted.at < at) {
        const bytes = await content(counted.at, Math.min(at - counted.at, LARGE_PIECE));
        const end = counted.at + bytes.length < at ? characterStart(bytes, bytes.length - 1) : bytes.length;
        if (end <= 0) break;
        counted = { line, at: counted.at + end, characters: counted.characters + readableFileText(bytes.subarray(0, end)).length };
      }
      const from = Math.max(lineStart, at - SHOWN_BEFORE * CHARACTER);
      const ahead = await content(from, at - from);
      const led = lastChars(readableFileText(from === lineStart ? ahead : ahead.subarray(characterStart(ahead, 3))), SHOWN_BEFORE);
      const after = await content(at, SHORT_LINE * CHARACTER);
      const end = after.indexOf(LINE_FEED);
      const rest = after.subarray(0, end < 0 ? wholeCharacters(after) : end);
      const text = readableFileText(rest).replace(/\r$/, '');
      const shown = firstChars(text, SHORT_LINE - led.length);
      const isEnd = shown.length === text.length && (end >= 0 || after.length < SHORT_LINE * CHARACTER);
      lines.push({ line, text: `${led.length < counted.characters ? '…' : ''}${led}${shown}${isEnd ? '' : '…'}`, character: counted.characters + 1 });
      const shownTo = at + (isEnd ? rest.length : Buffer.byteLength(shown));
      used += 1;
      while (used < places.length && places[used]!.line === line && places[used]!.at + (places[used]!.found?.length ?? 0) <= shownTo) used += 1;
    }
    return { lines, used, isChanged };
  } finally {
    closeSync(fd);
  }
}

const NOTHING: Buffer = Buffer.alloc(0);
const ENTRY = /^(\d+):(\d+):(\d+):/;
/** ripgrep gives a found text up to so many bytes, and this instead of a longer one. */
export const MOST_FOUND_BYTES = 300;
const LONGER = '[Omitted long matching line]';

/** Finds bytes that are none of UTF-8, when it is searched for beside a pattern. */
export const OLD_BYTES = '(?-u:[\\xC0\\xC1\\xF5-\\xFF]|[\\xC2-\\xF4](?:[\\x00-\\x7F\\xC0-\\xFF]|$)|(?:^|[\\x00-\\x7F])[\\x80-\\xBF])';

/**
 * Reads what ripgrep writes with `--heading -0 -o -n --column -b`: the path of a file and a zero byte, an entry
 * `line:column:byte:text` for each place, and an empty line before the next file.
 */
export class RipgrepReader {
  /** The files that were only searched up to a byte that is in no text. */
  readonly partlySearched = new Set<SearchedFile>();
  /** The files with `OLD_BYTES` in them. What was found there doesn't count. */
  readonly old = new Set<SearchedFile>();
  private rest = NOTHING;
  private file: SearchedFile | undefined;
  private isInFile = false;

  /** `skips`: a file that is not to be named. */
  constructor(private readonly found: Found, private readonly folder: number, private readonly skips: (path: string) => boolean) {}

  add(piece: Uint8Array): void {
    let data: Buffer = this.rest.length > 0 ? Buffer.concat([this.rest, piece]) : Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
    while (data.length > 0) {
      if (!this.isInFile) {
        const end = data.indexOf(0);
        if (end < 0) break;
        const path = data.subarray(0, end).toString().replace(/^\.\//, '');
        this.file = this.skips(path) ? undefined : this.found.file(this.folder, path);
        this.isInFile = true;
        data = data.subarray(end + 1);
        continue;
      }
      if (data[0] === LINE_FEED) {
        this.isInFile = false;
        data = data.subarray(1);
        continue;
      }
      const end = data.indexOf('\n\n');
      const entries = data.subarray(0, end >= 0 ? end + 1 : data.lastIndexOf(LINE_FEED) + 1);
      if (entries.length === 0) break;
      if (this.file && !this.old.has(this.file)) this.take(this.file, entries);
      data = data.subarray(entries.length);
    }
    this.rest = Buffer.from(data);
  }

  private take(file: SearchedFile, entries: Buffer): void {
    if (!isUtf8(entries)) {
      this.found.forget(file);
      this.old.add(file);
      return;
    }
    let count = newLinesIn(entries);
    const last = entries.subarray(entries.lastIndexOf(LINE_FEED, entries.length - 2) + 1);
    if (!ENTRY.test(last.subarray(0, 64).toString('latin1'))) {
      // After the entries it says that it stops there.
      count -= 1;
      this.partlySearched.add(file);
    }
    this.found.add(file, count);
    for (let [i, from] = [0, 0]; i < count && this.found.wants(file); i += 1) {
      const end = entries.indexOf(LINE_FEED, from);
      const entry = entries.subarray(from, end).toString('latin1');
      from = end + 1;
      const [head = '', line, column, at] = ENTRY.exec(entry) ?? [];
      // For a pattern every entry ends with a carriage return, LONGER too.
      const text = entry.slice(head.length).replace(/\r$/, '');
      this.found.keep(file, { line: Number(line), at: Number(at), before: Number(column) - 1, found: text === LONGER ? undefined : text });
    }
  }
}
