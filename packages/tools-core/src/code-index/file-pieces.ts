/** Reads files of any size for the code index and cuts them into pieces. */
import { createHash } from 'node:crypto';
import { closeSync, readSync } from 'node:fs';
import type { Pace } from '@goodvibes/sandbox';
import { utf16Of } from '../file-content.ts';
import { readableFileText } from '../file-text.ts';
import { TOLD_BY_BYTES } from '../search-in-file.ts';
import { textPieces } from '../text-lines.ts';
import { chunkCodeFile, DEFAULT_WINDOW_LINES, DEFAULT_WINDOW_OVERLAP_LINES, detectCodeLanguage, roomBeside, splitLines, type CodeChunkDraft } from './chunking.ts';

/** Up to this size a file is read at once, and cut where its functions and classes begin and end. */
export const WHOLE_FILE_BYTES = 1024 * 1024;
/** Nobody writes a longer line, and there is nothing in one to find: it is a bundle, or data in a single line. */
const LONGEST_LINE_BYTES = 1_000_000;
/** So much of a piece the next one repeats at most. */
const OVERLAP_CHARS = 2_000;
const LINE_FEED = 0x0a;
const MARK = Buffer.from('\ufeff');

const holdsNoText = (bytes: Buffer): boolean => utf16Of(bytes) === undefined && bytes.subarray(0, TOLD_BY_BYTES).includes(0);

export interface FileToCut {
  readonly path: string;
  readonly sizeBytes: number;
  /** Opens it, each time from its beginning on. */
  readonly open: () => number;
}

export interface CutFile {
  readonly hash: string;
  /** Its pieces, some at a time. */
  readonly pieces: () => AsyncIterable<readonly CodeChunkDraft[]>;
}

/** `undefined` for a file that holds no text. */
export async function readFileToCut(file: FileToCut, pace: Pace): Promise<CutFile | undefined> {
  return file.sizeBytes <= WHOLE_FILE_BYTES ? readWhole(file) : readLarge(file, pace);
}

/** One place for all files that are read at once: they are done with before the next one is read. */
let place: Buffer | undefined;

function readWhole({ path, sizeBytes, open }: FileToCut): CutFile | undefined {
  const all = place ??= Buffer.allocUnsafeSlow(WHOLE_FILE_BYTES);
  let length = 0;
  const fd = open();
  try {
    for (let count = -1; count !== 0 && length < sizeBytes; length += count) count = readSync(fd, all, length, sizeBytes - length, length);
  } finally {
    closeSync(fd);
  }
  const bytes = all.subarray(0, length);
  if (holdsNoText(bytes)) return undefined;
  const text = readableFileText(bytes);
  return {
    hash: createHash('sha256').update(bytes).digest('hex'),
    async *pieces() {
      yield (await chunkCodeFile(path, text)).chunks;
    },
  };
}

async function readLarge(file: FileToCut, pace: Pace): Promise<CutFile | undefined> {
  const hash = createHash('sha256');
  const fd = file.open();
  try {
    let isFirst = true;
    for await (const { bytes } of textPieces(fd)) {
      if (isFirst && holdsNoText(bytes)) return undefined;
      isFirst = false;
      hash.update(bytes);
      if (pace.isDue()) await pace.rest();
    }
  } finally {
    closeSync(fd);
  }
  return { hash: hash.digest('hex'), pieces: () => cutLarge(file, pace) };
}

interface PlacedLine {
  readonly text: string;
  readonly line: number;
  /** Where it begins and ends in the content of the file, as `contentAt` counts. */
  readonly from: number;
  readonly to: number;
}

const charsIn = (lines: readonly PlacedLine[]): number => lines.reduce((sum, { text }) => sum + text.length + 1, 0);

/** Pieces of some lines each. The next one repeats the last lines of the one before. */
async function* cutLarge({ path, open }: FileToCut, pace: Pace): AsyncGenerator<readonly CodeChunkDraft[]> {
  const lang = detectCodeLanguage(path);
  const header = `${lang} window ${path}`;
  const room = roomBeside(header);
  let lines: PlacedLine[] = [];
  /** How many of them are in the last piece already. */
  let repeated = 0;
  let [chars, count, begin] = [0, 0, 0];
  const goOnWith = (kept: PlacedLine[]): void => {
    lines = kept;
    repeated = kept.length;
    chars = charsIn(kept);
  };
  const cut = (): readonly CodeChunkDraft[] => {
    if (lines.length === repeated) return [];
    return splitLines(header, lines.map(({ text }) => text)).map(({ first, last, ...piece }) => {
      const [{ line: startLine, from: startByte }, { line: endLine, to: endByte }] = [lines[first]!, lines[last]!];
      return { chunkId: `${path}#${count++}`, path, lang, symbol: '', kind: 'window', startLine, endLine, startByte, endByte, ...piece };
    });
  };
  const fd = open();
  try {
    for await (const { bytes, line, newLines, before } of textPieces(fd)) {
      if (line === 1 && before === 0 && bytes.subarray(0, MARK.length).equals(MARK)) begin = -MARK.length;
      for (let [number, at] = [line, 0]; at < bytes.length; number += 1) {
        const end = bytes.indexOf(LINE_FEED, at);
        const to = end < 0 ? bytes.length : end;
        if ((number === line && before > 0) || (newLines === 0 && bytes.length > LONGEST_LINE_BYTES)) {
          yield cut();
          goOnWith([]);
        } else {
          const text = readableFileText(bytes.subarray(at, to));
          if (lines.length === DEFAULT_WINDOW_LINES || chars + text.length > room) {
            yield cut();
            const last = lines.slice(-DEFAULT_WINDOW_OVERLAP_LINES);
            goOnWith(charsIn(last) <= Math.min(OVERLAP_CHARS, room - text.length) ? last : []);
          }
          lines.push({ text, line: number, from: Math.max(0, begin + at), to: begin + to });
          chars += text.length + 1;
          if (pace.isDue()) await pace.rest();
        }
        at = to + 1;
      }
      begin += bytes.length;
    }
    yield cut();
  } finally {
    closeSync(fd);
  }
}
