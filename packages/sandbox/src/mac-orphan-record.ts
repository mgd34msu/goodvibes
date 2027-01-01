/**
 * What a program on macOS has left running without its parent, in a small file beside its open one. Should GoodVibes itself be
 * killed, nobody else can say any more whose that is: the shell that waits for that (see "orphan-process-cleanup.ts") and the next
 * start end it by this file. Each line holds the number of a process and, for good, the one the system never gives again.
 */
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';

/** The empty file a program has open. */
export const openFileNameOf = (id: string): string => `goodvibes-program-${id}`;
export const openFileOf = (id: string): string => join(tmpdir(), openFileNameOf(id));

/** The shell knows this ending too. */
export const leftFileOf = (id: string): string => `${openFileOf(id)}.left`;

/** Without `O_NONBLOCK`, a pipe put in its place would hold up whoever opens it. */
const { O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_TRUNC, O_WRONLY } = constants;

export function writeLeft(id: string, processes: readonly { readonly pid: number; readonly own: bigint }[]): void {
  try {
    const file = openSync(leftFileOf(id), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      writeSync(file, processes.map(({ pid, own }) => `${pid} ${own}\n`).join(''));
    } finally {
      closeSync(file);
    }
  } catch {
    // Then only this GoodVibes knows it.
  }
}

export function removeLeft(id: string): void {
  try {
    rmSync(leftFileOf(id), { force: true });
  } catch {
    // The numbers in it belong to nothing that runs.
  }
}

/** The numbers that are never given again, except after a restart of the computer. */
export function readLeft(id: string): readonly bigint[] {
  try {
    const file = openSync(leftFileOf(id), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const { uid, mtimeMs } = fstatSync(file);
      if (uid !== process.getuid?.() || mtimeMs < Date.now() - uptime() * 1_000) return [];
      return [...readFileSync(file, 'utf8').matchAll(/^\d+ (\d+)$/gm)].map(([, own = '']) => BigInt(own));
    } finally {
      closeSync(file);
    }
  } catch {
    return [];
  }
}
