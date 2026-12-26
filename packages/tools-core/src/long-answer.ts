import { join } from 'node:path';
import { firstChars, lastChars } from '@goodvibes/contracts';
import { LongOutput, newLinesIn, shownOutput } from '@goodvibes/sandbox';

/** For the words about what is missing. */
const ROOM_FOR_WORDS = 1_000;
const PIECE_BYTES = 1024 * 1024;

/**
 * What a model gets of a tool's answer: all of it, or of one longer than `shown` characters the beginning and the end, and
 * where it can read the rest. `folder` is the one of the session, whose commands and `read` know its temporary files.
 */
export async function answerForModel(answer: string, shown: number, folder: string | undefined): Promise<string> {
  if (answer.length <= shown) return answer;
  const all = Buffer.from(answer);
  const kept = new LongOutput(0, folder === undefined ? undefined : { folder: join(folder, 'tmp'), shownAs: '$TMPDIR' });
  for (let at = 0; at < all.length; at += PIECE_BYTES) await kept.add(all.subarray(at, at + PIECE_BYTES));
  await kept.finish();
  const room = Math.max(0, shown - ROOM_FOR_WORDS);
  const start = Math.floor(room * 0.6);
  return shownOutput({
    start: Buffer.from(firstChars(answer, start)),
    end: Buffer.from(lastChars(answer, room - start)),
    bytes: all.length,
    newLines: newLinesIn(all),
    isInLine: !answer.endsWith('\n'),
    path: kept.all.path,
    inFile: kept.bytesInFile,
  });
}
