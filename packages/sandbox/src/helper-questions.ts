import { closeSync, constants, openSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { makePipe } from './held-folder.ts';
import { removeIfPossible } from './rights.ts';

/**
 * The two pipes begin with this. The helper gets the path up to here (see `ask` in `mount-helper.ts`), or knows that they lie
 * beside the copies of Git's settings.
 */
export const QUESTIONS = 'questions';
/** After the path of such a copy: what a program is to read instead (see `lookAndPutRealFirst` in `git-settings.ts`). */
export const ASIDE = '.aside';
const [ASKED, TOLD] = ['asked', 'told'];
/** An answer can be longer than what the system keeps in a pipe. How soon there is room again after the helper has read. */
const AGAIN_MS = 1;

/**
 * What the helper of a running command asks GoodVibes, one after the other: a path, for which the answer is what the
 * helper's list would have said if it had been known before that the command needs it. The path of a copy of Git's settings
 * says that the command has written to it, or that others have changed the real ones: then the answer comes once GoodVibes has
 * looked, and is an `AfterLook`. The command can't reach the pipes, and an answer goes by nothing but what GoodVibes finds
 * there itself.
 */
export class HelperQuestions {
  readonly path: string;
  private isOver = false;
  private stop: (() => void) | undefined;

  constructor(private readonly dir: string, private readonly answerTo: (path: string) => string) {
    this.path = join(dir, QUESTIONS);
  }

  /** Whether it can be asked. */
  begin(): boolean {
    let [asked, told] = [-1, -1];
    try {
      HelperQuestions.remove(this.dir);
      for (const name of [ASKED, TOLD]) makePipe(`${this.path}.${name}`);
      // Open at both ends. Once they are closed here, the helper is told that nobody answers.
      const how = constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW;
      told = openSync(`${this.path}.${TOLD}`, how);
      asked = openSync(`${this.path}.${ASKED}`, how);
    } catch {
      for (const fd of [asked, told]) if (fd >= 0) closeSync(fd);
      return false;
    }
    const reader = Bun.file(asked).stream().getReader();
    const listen = async (): Promise<void> => {
      let rest = Buffer.alloc(0);
      while (!this.isOver) {
        const { value, done } = await reader.read();
        if (done) return;
        rest = Buffer.concat([rest, value]);
        for (let end = rest.indexOf(0); end >= 0 && !this.isOver; end = rest.indexOf(0)) {
          await this.tell(told, this.answer(rest.toString('utf8', 0, end)));
          rest = rest.subarray(end + 1);
        }
      }
    };
    const listening = listen().catch(() => {}).finally(() => {
      closeSync(asked);
      closeSync(told);
    });
    this.stop = () => {
      this.isOver = true;
      void reader.cancel().catch(() => {}).then(() => listening);
    };
    return true;
  }

  finish(): void {
    this.stop?.();
    this.stop = undefined;
    HelperQuestions.remove(this.dir);
  }

  /** Also what a GoodVibes has left behind that is no longer running. */
  static remove(dir: string): void {
    for (const name of [ASKED, TOLD]) removeIfPossible(join(dir, `${QUESTIONS}.${name}`));
  }

  /** The answer with its length in front. The helper waits for one in any case. */
  private answer(path: string): Buffer {
    let text = Buffer.alloc(0);
    try {
      text = Buffer.from(this.answerTo(path));
    } catch {
      // Nothing is opened then.
    }
    const length = Buffer.alloc(4);
    length.writeUInt32LE(text.length);
    return Buffer.concat([length, text]);
  }

  private async tell(told: number, all: Buffer): Promise<void> {
    for (let at = 0; at < all.length && !this.isOver;) {
      try {
        at += writeSync(told, all, at);
      } catch (err) {
        if (!(err instanceof Error && 'code' in err && err.code === 'EAGAIN')) throw err;
        await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
      }
    }
  }
}
