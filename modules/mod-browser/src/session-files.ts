/**
 * Chromium writes into plain files what the pages show and have sent, to open them again. Some shops send a card in a way that
 * gets it in there, however it was typed: with a form they make for it, or once more from the next page. So its number and its CVV
 * are overwritten in these files as soon as they are there, until the browser has ended. Everything else in them stays.
 */
import { constants, existsSync, mkdirSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { open, readdir, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

const FILE_START = 'SNSS';
/** `FILE_START` and a version, each of four bytes. Then come the entries, each behind its length of two bytes. */
const HEAD_BYTES = 8;
const LENGTH_BYTES = 2;
/** What can stand between two digits of a number: spaces, in a sent form too, and the zero byte of a text with two bytes for each sign. */
const BETWEEN_DIGITS = '(?:[\\0 +-]|%20){0,4}';

const folderIn = (profileDir: string): string => join(profileDir, 'Default', 'Sessions');
/** It is there from when a card is typed until the browser has ended and nothing of the card is left in the files. */
const markIn = (profileDir: string): string => join(profileDir, 'card-typed');

const withoutDigits = (text: string): string => text.replace(/%20|\d/g, (sign) => (sign === '%20' ? sign : '0'));

/**
 * After a GoodVibes that was killed while a card was in its browser, once that browser has ended. Nobody knows here which card it
 * was, so the open pages of that time are forgotten.
 */
export function forgetPagesWithCard(profileDir: string): void {
  if (!existsSync(markIn(profileDir))) return;
  rmSync(folderIn(profileDir), { recursive: true, force: true });
  rmSync(markIn(profileDir), { force: true });
}

/** These files of one running browser. */
export class SessionFiles {
  private readonly numbers = new Map<string, RegExp>();
  private readonly codes = new Map<string, RegExp>();
  /** How far each file has been looked through. A file that is begun anew gets another name. */
  private readonly lookedAt = new Map<string, number>();
  private watcher: FSWatcher | undefined;
  private isDue = false;
  private looking: Promise<boolean> | undefined;
  private ending: Promise<void> | undefined;

  constructor(private readonly profileDir: string) {}

  /** Before a card is typed. */
  keepOut({ number, securityCode }: { readonly number?: string | undefined; readonly securityCode?: string | undefined }): void {
    const digits = number?.replace(/\D+/g, '');
    const code = securityCode?.replace(/\D+/g, '');
    if (digits) this.numbers.set(digits, new RegExp([...digits].join(BETWEEN_DIGITS), 'g'));
    if (code) this.codes.set(code, new RegExp(`(?<!\\d\\0?)${[...code].join('\\0?')}(?!\\0?\\d)`, 'g'));
    if (this.numbers.size === 0 || this.watcher || this.ending) return;
    try {
      const folder = folderIn(this.profileDir);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      writeFileSync(markIn(this.profileDir), '', { mode: 0o600 });
      this.watcher = watch(folder, { persistent: false }, () => { void this.look(); });
      this.watcher.on('error', () => {});
    } catch {
      // The purchase goes on, and the files are looked through once the browser has ended.
    }
  }

  /** Once the browser has ended and has written its last. */
  end(): Promise<void> {
    this.ending ??= (async () => {
      this.watcher?.close();
      if (this.numbers.size > 0 && await this.look()) rmSync(markIn(this.profileDir), { force: true });
      this.numbers.clear();
      this.codes.clear();
    })().catch(() => {});
    return this.ending;
  }

  /** Whether all files could be looked through. What is written meanwhile is looked at too before this is done. */
  private look(): Promise<boolean> {
    this.isDue = true;
    this.looking ??= (async () => {
      let isWhole = true;
      while (this.isDue) {
        this.isDue = false;
        isWhole = true;
        for (const name of await readdir(folderIn(this.profileDir))) isWhole = await this.lookInto(name) && isWhole;
      }
      return isWhole;
    })().catch(() => false).finally(() => { this.looking = undefined; });
    return this.looking;
  }

  private async lookInto(name: string): Promise<boolean> {
    let file: FileHandle | undefined;
    try {
      file = await open(join(folderIn(this.profileDir), name), constants.O_RDWR | constants.O_NOFOLLOW);
      await this.cleanRest(file, name);
      return true;
    } catch (err) {
      // Chromium has deleted it meanwhile.
      return (err as NodeJS.ErrnoException).code === 'ENOENT';
    } finally {
      await file?.close();
    }
  }

  /** Overwrites the card in what has come to a file since it was looked through last. Chromium only adds to its end. */
  private async cleanRest(file: FileHandle, name: string): Promise<void> {
    const { size } = await file.stat();
    const from = this.lookedAt.get(name) ?? 0;
    if (size <= from) return;
    const { bytesRead, buffer } = await file.read(Buffer.alloc(size - from), 0, size - from, from);
    const clean = async (at: number, length: number): Promise<void> => {
      const now = this.cleaned(buffer.toString('latin1', at, at + length));
      if (now !== undefined) await file.write(Buffer.from(now, 'latin1'), 0, length, from + at);
    };
    if (from === 0 && buffer.toString('latin1', 0, FILE_START.length) !== FILE_START) {
      await clean(0, bytesRead);
      return;
    }
    if (from === 0 && bytesRead < HEAD_BYTES) return;
    let at = from === 0 ? HEAD_BYTES : 0;
    while (at + LENGTH_BYTES <= bytesRead) {
      const length = buffer.readUInt16LE(at);
      // The rest of this one comes later.
      if (at + LENGTH_BYTES + length > bytesRead) break;
      await clean(at + LENGTH_BYTES, length);
      at += LENGTH_BYTES + length;
    }
    this.lookedAt.set(name, from + at);
  }

  /** An entry without the card, if it has one in it. A CVV is a short number, and only one beside the card is meant. */
  private cleaned(entry: string): string | undefined {
    let now = entry;
    for (const number of this.numbers.values()) now = now.replace(number, withoutDigits);
    if (now === entry) return undefined;
    for (const code of this.codes.values()) now = now.replace(code, withoutDigits);
    return now;
  }
}
