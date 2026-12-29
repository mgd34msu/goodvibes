/** Where the files of mails and chats go on this computer: into the Downloads folder, or to the desktop's own app for them. */
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdir, open, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { firstChars } from '@goodvibes/contracts';
import { isDiskFull, removeUnfinishedFiles, unfinishedName, whyDiskFull } from '@goodvibes/sandbox';

/** What the desktop has apps for. A program is not among them: it would run. */
export const FOR_THE_DESKTOP = /\.(?:pdf|docx?|xlsx?|pptx?|od[tsp]|rtf|epub|png|jpe?g|gif|webp|bmp|avif|hei[cf]|tiff?|mp3|m4a|aac|flac|wav|og[agv]|opus|mp4|m4v|mov|mkv|webm|avi|mpe?g)$/i;

/** A longer text is read better in the saved file. */
export const MAX_TEXT_CHARS = 1_000_000;

/** What a file system takes as one name, with some room for a number. */
const MAX_NAME_BYTES = 240;

function fileName(name: string, number = 0): string {
  const { name: stem, ext } = parse(name.replace(/[/\\\0]/g, '_') || 'file');
  const end = `${number > 0 ? ` (${number})` : ''}${Buffer.byteLength(ext) < 40 ? ext : ''}`;
  // A mail can give a file a name of many thousand letters
  let start = Array.from(firstChars(stem, MAX_NAME_BYTES));
  while (Buffer.byteLength(start.join('')) + Buffer.byteLength(end) > MAX_NAME_BYTES) start = start.slice(0, -1);
  return `${start.join('')}${end}`;
}

/** The Downloads folder, which has another name on a desktop in another language. */
export function downloadsFolder(): string {
  const home = homedir();
  try {
    const known = readFileSync(join(process.env['XDG_CONFIG_HOME'] || join(home, '.config'), 'user-dirs.dirs'), 'utf8');
    const folder = /^\s*XDG_DOWNLOAD_DIR="(.+)"/m.exec(known)?.[1]?.replace(/^\$HOME(?=\/|$)/, () => home);
    if (folder?.startsWith('/')) return resolve(folder);
  } catch { /* no desktop has written one down */ }
  return join(home, 'Downloads');
}

/** Marks a file as one that came from outside, as mail programs do: macOS then asks before it runs a program. */
function markAsFromOutside(path: string): void {
  if (process.platform !== 'darwin') return;
  const { symbols, close } = dlopen('/usr/lib/libSystem.B.dylib', {
    setxattr: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.i32], returns: FFIType.i32 },
  });
  const time = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
  const value = Buffer.from(`0081;${time};GoodVibes;`);
  const result = symbols.setxattr(Buffer.from(`${path}\0`), Buffer.from('com.apple.quarantine\0'), value, value.length, 0, 0);
  close();
  if (result !== 0) throw new Error('macOS did not mark the file as one from outside, so it was not saved');
}

async function writeAll(file: FileHandle, bytes: Uint8Array): Promise<void> {
  for (let written = 0; written < bytes.length;) written += (await file.write(bytes, written)).bytesWritten;
}

/** Says plainly that the disk is full. What there was of the file has to be gone by then: its room is free again. */
async function sayingWhy<T>(folder: string, sizeBytes: number, job: () => Promise<T>): Promise<T> {
  try {
    return await job();
  } catch (err) {
    throw isDiskFull(err) ? new Error(`The file could not be saved, as ${whyDiskFull(err, folder, sizeBytes)}.`) : err;
  }
}

/** Save a file under a name that is still free, and return its path. */
export async function saveToDownloads(name: string, bytes: Uint8Array): Promise<string> {
  const folder = downloadsFolder();
  return sayingWhy(folder, bytes.length, () => saveIn(folder, name, bytes));
}

async function saveIn(folder: string, name: string, bytes: Uint8Array): Promise<string> {
  await mkdir(folder, { recursive: true });
  for (let number = 0; ; number += 1) {
    const path = join(folder, fileName(name, number));
    let file: FileHandle;
    try {
      file = await open(path, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    try {
      try {
        await writeAll(file, bytes);
      } finally {
        await file.close();
      }
      markAsFromOutside(path);
    } catch (err) {
      // On a full disk there is only a part of it
      await rm(path, { force: true });
      throw err;
    }
    return path;
  }
}

/** A file that comes into the Downloads folder piece by piece. It stands there under its name once it is whole. */
export interface ComingFile {
  readonly write: (bytes: Uint8Array) => Promise<void>;
  /** Gives its path, under a name that was still free. */
  readonly finish: () => Promise<string>;
  /** Nothing of it stays. */
  readonly drop: () => Promise<void>;
}

/** Only this user can read it. */
export async function beginDownload(name: string, sizeBytes: number, { isFromOutside = false }: { readonly isFromOutside?: boolean } = {}): Promise<ComingFile> {
  const folder = downloadsFolder();
  const { write, finish, drop } = await sayingWhy(folder, sizeBytes, () => beginIn(folder, name, isFromOutside));
  const orDrop = <T>(job: () => Promise<T>): Promise<T> => sayingWhy(folder, sizeBytes, async () => {
    try {
      return await job();
    } catch (err) {
      await drop();
      throw err;
    }
  });
  return { write: (bytes) => orDrop(() => write(bytes)), finish: () => orDrop(finish), drop };
}

async function beginIn(folder: string, name: string, isFromOutside: boolean): Promise<ComingFile> {
  await mkdir(folder, { recursive: true });
  // What an app that was ended by force has left
  removeUnfinishedFiles(folder, 'project');
  const arriving = join(folder, unfinishedName(fileName(name)));
  const file = await open(arriving, 'wx', 0o600);
  const removeAtExit = (): void => rmSync(arriving, { force: true });
  process.once('exit', removeAtExit);
  const drop = async (): Promise<void> => {
    await file.close().catch(() => {});
    await rm(arriving, { force: true });
    process.off('exit', removeAtExit);
  };
  return {
    write: (bytes) => writeAll(file, bytes),
    finish: async () => {
      await file.close();
      if (isFromOutside) markAsFromOutside(arriving);
      for (let number = 0; ; number += 1) {
        const path = join(folder, fileName(name, number));
        try {
          // Takes the name, which nothing else can take then
          await writeFile(path, '', { flag: 'wx' });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw err;
        }
        try {
          renameSync(arriving, path);
        } catch (err) {
          await rm(path, { force: true });
          throw err;
        }
        process.off('exit', removeAtExit);
        return path;
      }
    },
    drop,
  };
}

/**
 * Where a file lies for the desktop's app, and only for this user. It is put there the first time and stays, with what
 * the user has changed in it since.
 */
export async function placeToOpen(
  dataDir: string,
  file: { readonly id: string; readonly filename: string; readonly sizeBytes: number },
  /** Writes what is in it. */
  fill: (write: (bytes: Uint8Array) => Promise<void>) => Promise<void>,
): Promise<string> {
  const folder = join(dataDir, 'opened-files', file.id.replace(/\W/g, '_'));
  const path = join(folder, fileName(file.filename));
  if (existsSync(path)) return path;
  return sayingWhy(dataDir, file.sizeBytes, async () => {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    // Under another name until it is whole
    const arriving = join(folder, unfinishedName(fileName(file.filename)));
    try {
      const coming = await open(arriving, 'wx', 0o600);
      try {
        await fill((bytes) => writeAll(coming, bytes));
      } finally {
        await coming.close();
      }
      markAsFromOutside(arriving);
      if (!existsSync(path)) renameSync(arriving, path);
    } finally {
      await rm(arriving, { force: true });
    }
    return path;
  });
}
