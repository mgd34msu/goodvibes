/** Reading a file whose path was typed in, or dropped on the terminal, which writes it with quotes or backslashes. */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function typedPath(typed: string): string {
  const quoted = /^(['"])(.*)\1$/s.exec(typed.trim())?.[2];
  const path = quoted ?? (process.platform === 'win32' ? typed.trim() : typed.trim().replace(/\\(.)/g, '$1'));
  return path === '~' || /^~[/\\]/.test(path) ? join(homedir(), path.slice(1)) : resolve(path);
}

export async function readTypedFile(typed: string): Promise<string> {
  const path = typedPath(typed);
  try {
    return await readFile(path, 'utf8');
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === 'ENOENT') throw new Error(`There is no file ${path}`);
    if (code === 'EISDIR') throw new Error(`${path} is a folder`);
    throw err;
  }
}
