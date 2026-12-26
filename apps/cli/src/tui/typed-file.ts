/** Files of this computer whose path is typed in, or dropped on the terminal, which writes it with quotes or backslashes. */
import { constants } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { collapseHome } from './splash.ts';

const isWindows = process.platform === 'win32';

/** Begins with a quote, and every quote in it is closed again. */
const IN_QUOTES = /^(?=['"])(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^'"\\])+$/s;
const QUOTED_PIECE = /'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(.)|[^'"\\]+/gs;
/** Paths with spaces between them, each with quotes or backslashes around its own. */
const WORD = isWindows ? /"[^"]*"|\S+/g : /(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])+/gs;

function plainPath(typed: string): string {
  const path = typed.trim();
  if (isWindows) return /^(['"])(.*)\1$/s.exec(path)?.[2] ?? path;
  // Without a quote at the beginning, one further on belongs to the name.
  if (!IN_QUOTES.test(path)) return path.replace(/\\(.)/gs, '$1');
  return path.replace(QUOTED_PIECE, (piece, single?: string, double?: string, escaped?: string) => (
    single ?? double?.replace(/\\(["\\$`])/g, '$1') ?? escaped ?? piece
  ));
}

const fromHome = (path: string, folder: string): string => (
  /^~(?:[/\\]|$)/.test(path) ? resolve(join(homedir(), path.replace('~', ''))) : resolve(folder, path)
);

export const typedPath = (typed: string): string => fromHome(plainPath(typed), process.cwd());

/** The files that were dropped on the terminal, when that is what a pasted text says. */
export function droppedFiles(pasted: string): readonly string[] {
  const several = (pasted.match(WORD) ?? []).map(plainPath);
  const paths = several.length > 1 && several.every((path) => isAbsolute(path)) ? several : [plainPath(pasted)];
  return paths.filter((path) => isAbsolute(path));
}

function whyNotRead(err: unknown, path: string): Error {
  const { code } = err as NodeJS.ErrnoException;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Error(`There is no file ${path}`);
  if (code === 'EISDIR') return new Error(`${path} is a folder`);
  if (code === 'EACCES' || code === 'EPERM') return new Error(`${path} may not be read`);
  return err instanceof Error ? err : new Error(String(err));
}

export async function readTypedFile(typed: string): Promise<string> {
  const path = typedPath(typed);
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    throw whyNotRead(err, path);
  }
}

/** Where a path leads that is still typed: the folder, and the beginning of a name in it. Without one it leads into `from`. */
export function typedPlace(typed: string, from: string): { readonly folder: string; readonly start: string } {
  const path = isWindows ? plainPath(typed).replaceAll('\\', '/') : plainPath(typed);
  const [, folder = '', start = ''] = /^(.*\/)?(.*)$/s.exec(path) ?? [];
  const isFolder = start === '..' || path === '~';
  return isFolder ? { folder: fromHome(path, from), start: '' } : { folder: fromHome(folder, from), start };
}

/** What to type to get into a folder. */
export const asTyped = (folder: string): string => `${isWindows ? folder : collapseHome(folder).replace(/[\\'"]/g, '\\$&')}/`;

export interface FolderEntry {
  readonly name: string;
  readonly isFolder: boolean;
}

/** What is in a folder, by name. */
export async function entriesOf(folder: string): Promise<readonly FolderEntry[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch((err: unknown) => {
    const { code } = err as NodeJS.ErrnoException;
    throw code === 'ENOENT' || code === 'ENOTDIR' ? new Error(`There is no folder ${folder}`) : whyNotRead(err, folder);
  });
  const listed = await Promise.all(entries.map(async (entry) => ({
    name: entry.name,
    isFolder: entry.isSymbolicLink()
      ? await stat(join(folder, entry.name)).then((target) => target.isDirectory(), () => false)
      : entry.isDirectory(),
  })));
  const { compare } = new Intl.Collator();
  return listed.sort((a, b) => compare(a.name, b.name));
}

/** The entries whose name begins like that, with the one that has just this name first. Hidden ones only after a dot. */
export function entriesLike(entries: readonly FolderEntry[], start: string): readonly FolderEntry[] {
  const wanted = start.toLowerCase();
  const found = entries.filter(({ name }) => name.toLowerCase().startsWith(wanted) && (wanted.startsWith('.') || !name.startsWith('.')));
  return [...found.filter(({ name }) => name === start), ...found.filter(({ name }) => name !== start)];
}

export interface OpenFile {
  readonly name: string;
  readonly sizeBytes: number;
  /** The bytes from one place up to another, in Base64. Fewer when the file has become smaller. */
  readonly read: (from: number, to: number) => Promise<string>;
  readonly close: () => Promise<void>;
}

/** Opens a file to be read piece by piece. It stays the same one, whatever comes to stand at its path. */
async function openFile(path: string): Promise<OpenFile> {
  // Something else than a file, such as a pipe, would hold up the opening.
  const file = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0)).catch((err: unknown) => {
    throw whyNotRead(err, path);
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error(`${path} is ${info.isDirectory() ? 'a folder' : 'not a file'}`);
    return {
      name: basename(path),
      sizeBytes: info.size,
      read: async (from, to) => {
        const bytes = Buffer.allocUnsafe(to - from);
        let length = 0;
        for (let isEnd = false; !isEnd && length < bytes.length;) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, from + length);
          length += bytesRead;
          isEnd = bytesRead === 0;
        }
        return bytes.toString('base64', 0, length);
      },
      close: () => file.close(),
    };
  } catch (err) {
    await file.close();
    throw err;
  }
}

export const closeFiles = async (files: readonly OpenFile[]): Promise<void> => {
  await Promise.all(files.map((file) => file.close()));
};

/** Opens all of the files, or none when one of them cannot be opened. */
export async function openFiles(paths: readonly string[]): Promise<readonly OpenFile[]> {
  const files: OpenFile[] = [];
  try {
    for (const path of paths) files.push(await openFile(path));
    return files;
  } catch (err) {
    await closeFiles(files);
    throw err;
  }
}
