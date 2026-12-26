import { join } from 'node:path';
import { firstChars, lastChars } from '@goodvibes/contracts';
import { LongOutput, shownOutput } from '@goodvibes/sandbox';

/** For the words about what is missing. */
const ROOM_FOR_WORDS = 1_000;
const PIECE_LENGTH = 1024 * 1024;
const NEW_LINE = 10;

const isFirstHalf = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;

/**
 * A tool's answer that comes piece by piece, however long it is. Of one longer than `shown` bytes there is the beginning and
 * the end, and all of it in `folder`, the one of the session: its commands and `read` know the temporary files there.
 */
export class LongAnswer {
  readonly output: LongOutput;
  private storing: Promise<void> = Promise.resolve();
  private isInLine = false;
  isEmpty = true;

  constructor(shown: number, folder: string | undefined) {
    this.output = new LongOutput(shown, folder === undefined ? undefined : { folder: join(folder, 'tmp'), shownAs: '$TMPDIR' });
  }

  /** Whoever waits for what this returns is not faster than the disk. */
  add(piece: string | Uint8Array): Promise<void> {
    if (piece.length === 0) return this.storing;
    this.isEmpty = false;
    this.isInLine = typeof piece === 'string' ? !piece.endsWith('\n') : piece.at(-1) !== NEW_LINE;
    this.storing = this.storing.then(async () => {
      for (let from = 0, to = 0; from < piece.length; from = to) {
        to = Math.min(piece.length, from + PIECE_LENGTH);
        if (typeof piece !== 'string') {
          await this.output.add(piece.subarray(from, to));
          continue;
        }
        // A character of two halves stays whole.
        if (to < piece.length && isFirstHalf(piece.charCodeAt(to - 1))) to += 1;
        await this.output.add(Buffer.from(piece.slice(from, to)));
      }
    });
    return this.storing;
  }

  /** The same for a text that begins in a line of its own. */
  addBelow(text: string): Promise<void> {
    return this.add(this.isInLine ? `\n${text}` : text);
  }

  /** When nothing more comes. Returns what there is to show. */
  async finish(): Promise<string> {
    await this.storing;
    await this.output.finish();
    return this.output.text();
  }
}

/**
 * What a model gets of a tool's answer: all of it, or of one longer than `shown` characters the beginning and the end, and
 * where it can read the rest.
 */
export async function answerForModel(answer: string, shown: number, folder: string | undefined): Promise<string> {
  if (answer.length <= shown) return answer;
  const kept = new LongAnswer(0, folder);
  await kept.add(answer);
  await kept.finish();
  const { bytes, lines, path } = kept.output.all;
  const isInLine = !answer.endsWith('\n');
  const room = Math.max(0, shown - ROOM_FOR_WORDS);
  const start = Math.floor(room * 0.6);
  return shownOutput({
    start: Buffer.from(firstChars(answer, start)),
    end: Buffer.from(lastChars(answer, room - start)),
    bytes,
    newLines: isInLine ? lines - 1 : lines,
    isInLine,
    path,
    inFile: kept.output.bytesInFile,
  });
}
