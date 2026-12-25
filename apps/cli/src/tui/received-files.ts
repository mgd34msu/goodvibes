/** Where the files of received mails go on this computer: into the Downloads folder, or to the desktop's own app for them. */
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';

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
function downloadsFolder(): string {
  const home = homedir();
  try {
    const known = readFileSync(join(process.env['XDG_CONFIG_HOME'] || join(home, '.config'), 'user-dirs.dirs'), 'utf8');
    const folder = /^\s*XDG_DOWNLOAD_DIR="(.+)"/m.exec(known)?.[1]?.replace(/^\$HOME(?=\/|$)/, () => home);
    if (folder?.startsWith('/')) return resolve(folder);
  } catch { /* no desktop has written one down */ }
  return join(home, 'Downloads');
}

/** Save a file under a name that is still free, and return its path. */
export async function saveToDownloads(name: string, bytes: Uint8Array): Promise<string> {
  const folder = downloadsFolder();
  await mkdir(folder, { recursive: true });
  for (let number = 0; ; number += 1) {
    const path = join(folder, fileName(name, number));
    try {
      await writeFile(path, bytes, { flag: 'wx' });
      return path;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

let openedDir: string | undefined;

/** Put a file where the desktop's app can open it, and only this user, and return its path. */
export async function writeToOpen(id: string, name: string, bytes: Uint8Array): Promise<string> {
  openedDir ??= mkdtempSync(join(tmpdir(), 'goodvibes-files-'));
  const folder = join(openedDir, id.replace(/\W/g, '_'));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, fileName(name));
  await writeFile(path, bytes, { mode: 0o600 });
  return path;
}
