/** Where the files of received mails go on this computer: into the Downloads folder, or to the desktop's own app for them. */
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { mkdir, open, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { removeUnfinishedFiles, unfinishedName } from '@goodvibes/sandbox';

/** What a file system takes as one name, with some room for a number. */
const MAX_NAME_BYTES = 240;

function fileName(name: string, number = 0): string {
  const { name: stem, ext } = parse(name.replace(/[/\\\0]/g, '_') || 'file');
  const end = `${number > 0 ? ` (${number})` : ''}${Buffer.byteLength(ext) < 40 ? ext : ''}`;
  let start = Array.from(stem);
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
  if (result !== 0) throw new Error('macOS did not mark the file as one from a mail, so it was not saved');
}

/** Save a file under a name that is still free, and return its path. */
export async function saveToDownloads(name: string, bytes: Uint8Array): Promise<string> {
  const folder = downloadsFolder();
  await mkdir(folder, { recursive: true });
  for (let number = 0; ; number += 1) {
    const path = join(folder, fileName(name, number));
    try {
      await writeFile(path, bytes, { flag: 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw err;
    }
    try {
      markAsFromOutside(path);
    } catch (err) {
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
export async function beginDownload(name: string): Promise<ComingFile> {
  const folder = downloadsFolder();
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
    write: async (bytes) => {
      for (let written = 0; written < bytes.length;) written += (await file.write(bytes, written)).bytesWritten;
    },
    finish: async () => {
      await file.close();
      for (let number = 0; ; number += 1) {
        const path = join(folder, fileName(name, number));
        try {
          // Takes the name, which nothing else can take then
          await writeFile(path, '', { flag: 'wx' });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'EEXIST') continue;
          throw err;
        }
        renameSync(arriving, path);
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
  file: { readonly id: string; readonly filename: string },
  read: () => Promise<Uint8Array>,
): Promise<string> {
  const folder = join(dataDir, 'opened-files', file.id.replace(/\W/g, '_'));
  const path = join(folder, fileName(file.filename));
  if (existsSync(path)) return path;
  const bytes = await read();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  // Under another name until it is whole
  const arriving = join(folder, unfinishedName(fileName(file.filename)));
  try {
    await writeFile(arriving, bytes, { mode: 0o600, flag: 'wx' });
    markAsFromOutside(arriving);
    if (!existsSync(path)) renameSync(arriving, path);
  } finally {
    await rm(arriving, { force: true });
  }
  return path;
}
