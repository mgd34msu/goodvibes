import { runBackendSyncProbe } from './backends.ts';

/** The file of a small library (`preloaded.h`) for this computer. In a compiled GoodVibes it lies in the program itself. */
export const libraryFor = (forX64: string, forArm64: string): string | null =>
  (process.platform !== 'linux' ? null : process.arch === 'x64' ? forX64 : process.arch === 'arm64' ? forArm64 : null);

/** Whether programs load this file before their own: none may be started from some drives, and its path can't have certain letters. */
export function isPreloaded(path: string): boolean {
  if (/[\s:$]/.test(path)) return false;
  const shown = runBackendSyncProbe(['env', `LD_PRELOAD=${path}`, 'cat', '/proc/self/maps'], { stdout: 'pipe', stderr: 'ignore' }).stdout;
  return Buffer.from(shown).includes(path);
}
