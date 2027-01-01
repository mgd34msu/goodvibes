import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runBackendSyncProbe, startForAfterEnd } from './backends.ts';
import { hashOf, keptFolder } from './git-identity.ts';
import { keepFolders } from './sandbox-support-folders.ts';

/** The file of a small library (`preloaded.h`) for this computer. In a compiled GoodVibes it lies in the program itself. */
export const libraryFor = (forX64: string, forArm64: string): string | null =>
  (process.platform !== 'linux' ? null : process.arch === 'x64' ? forX64 : process.arch === 'arm64' ? forArm64 : null);

/** Whether programs load this file before their own: none may be started from some drives, and its path can't have certain letters. */
export function isPreloaded(path: string): boolean {
  if (/[\s:$]/.test(path)) return false;
  const shown = runBackendSyncProbe(['env', `LD_PRELOAD=${path}`, 'cat', '/proc/self/maps'], { stdout: 'pipe', stderr: 'ignore' }).stdout;
  return Buffer.from(shown).includes(path);
}

/** By the path of a library. */
const watching = new Map<string, boolean>();

/** Whether this library, started as a program (`watching.h`), may see the calls of a program that doesn't load it. */
export function canWatch(library: string): boolean {
  let answer = watching.get(library);
  if (answer === undefined) {
    try {
      // Without a program to start, that is all it says.
      answer = runBackendSyncProbe([library], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
    } catch {
      answer = false;
    }
    watching.set(library, answer);
  }
  return answer;
}

const kept = new Map<string, string | null>();

/** One that stays for every command, where programs can load it: `file` is what `libraryFor` says. Null if they can't. */
export function keptLibrary(home: string, name: string, file: string | null): string | null {
  const key = `${name}\0${home}`;
  const known = kept.get(key);
  if (known !== undefined) return known;
  let library: string | null = null;
  if (file !== null) {
    const content = readFileSync(file);
    // It can be a program too (`watching.h`).
    const folder = keptFolder(home, `${name}-${hashOf(content)}`, [[`${name}.so`, content, 0o700]]);
    if (folder !== null && isPreloaded(join(folder, `${name}.so`))) {
      keepFolders([folder]);
      library = join(folder, `${name}.so`);
    } else {
      try {
        const own = mkdtempSync('/tmp/goodvibes-');
        startForAfterEnd(['sh', '-c', 'cat > /dev/null; rm -rf "$1"', 'sh', own]);
        const other = join(own, `${name}.so`);
        writeFileSync(other, content, { mode: 0o700 });
        if (isPreloaded(other)) library = other;
      } catch {
        // Then there is none.
      }
    }
  }
  kept.set(key, library);
  return library;
}
