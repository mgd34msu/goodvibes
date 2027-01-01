import { closeSync, constants, lstatSync, openSync, readFileSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { makePipe } from './folder-handle.ts';
import { Pace } from './cooperative-scheduling.ts';

/**
 * Landlock knows folders and no names. So where it is alone, the programs of a command get small libraries that ask here when
 * the system refuses something that is open to the command by its name (`asking.h`, `git-landlock-steps.ts` and `landlock-sibling-access.ts`). A
 * question comes by the named pipe `ask` in a folder of the command, and the answer goes to a place there with its name.
 *
 * The command can ask as well, and do with that folder what it wants. So nothing is taken for granted about a question.
 */

/** The named pipe for the questions. */
const QUESTIONS = 'ask';
/** The answers besides the errors of the system. */
export const DONE = 0;
export const NO = 255;
/** No question is longer, so that nothing gets in between. */
const LONGEST_QUESTION = 4096;
/** Something stands between any two questions that is in none of them. */
const BETWEEN = Buffer.from([0, 0]);

/** A handle on the place of a file, and on that of a folder. Node has no name for it. */
export const PLACE_OF_FILE = 0o10000000 | (constants.O_NOFOLLOW ?? 0);
export const PLACE = PLACE_OF_FILE | (constants.O_DIRECTORY ?? 0);

/** Paths are bytes, and need not be text. Here each byte is a letter. */
export const bytesOf = (path: string): Buffer => Buffer.from(path, 'latin1');
export const lettersOf = (path: string): string => Buffer.from(path).toString('latin1');
/** As everything else names it. */
export const textOf = (letters: string): string => bytesOf(letters).toString();

export const statOf = (path: string): BigIntStats | undefined => lstatSync(bytesOf(path), { bigint: true, throwIfNoEntry: false });

export const isSame = (a: BigIntStats | undefined, b: BigIntStats | undefined): boolean => a !== undefined && b !== undefined && a.dev === b.dev && a.ino === b.ino;

/** The answer that says what the system has said. */
export const errorNumber = (err: unknown): number => {
  const number = err instanceof Error && 'errno' in err && typeof err.errno === 'number' ? Math.abs(err.errno) : NO;
  return number > DONE && number < NO ? number : NO;
};

/** The permissions that new files of GoodVibes don't get. Asking the system for them any other way would take them away for a moment. */
let ownUmask: number | undefined;
export const umaskHere = (): number => ownUmask ??= Number.parseInt(/^Umask:\s*([0-7]+)/m.exec(readFileSync('/proc/self/status', 'latin1'))?.[1] ?? '22', 8);

/** What a question is called: the process that asks, and a number. */
const NAME = /^\d{1,10}-\d{1,10}$/;

/**
 * Answers what comes to this folder, which has no pipe for questions yet, until the returned function is called. Then nobody
 * waits for an answer any more.
 */
export function listenIn(folder: string, answer: (name: string, question: readonly string[]) => void): () => void {
  const questions = join(folder, QUESTIONS);
  // Never one that another command has had: what is left of that could still have it open.
  makePipe(questions);
  // Open at both ends, so that it goes on when the last program has ended.
  const fd = openSync(questions, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const reader = Bun.file(fd).stream().getReader();
  let isOver = false;
  const listen = async (): Promise<void> => {
    const pace = new Pace();
    let rest = Buffer.alloc(0);
    while (!isOver) {
      const { value, done } = await reader.read();
      if (done) return;
      rest = Buffer.concat([rest, value]);
      for (let cut = rest.indexOf(BETWEEN); cut >= 0 && !isOver; cut = rest.indexOf(BETWEEN)) {
        // One that isn't as it should be can leave another zero here.
        const [name = '', ...question] = cut > 0 ? rest.toString('latin1', rest[0] === 0 ? 1 : 0, cut).split('\0') : [];
        if (NAME.test(name)) answer(name, question);
        rest = rest.subarray(cut + BETWEEN.length);
        if (pace.isDue()) await pace.rest();
      }
      // That is no question.
      if (rest.length > LONGEST_QUESTION) rest = rest.subarray(-1);
    }
  };
  const listening = listen().catch(() => {}).finally(() => closeSync(fd));
  return () => {
    isOver = true;
    void reader.cancel().catch(() => {}).then(() => listening);
  };
}
