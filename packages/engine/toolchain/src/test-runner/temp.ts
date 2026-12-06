/**
 * Per-run temp directories for tests.
 *
 * `packages/engine/scripts/test.ts` creates one directory per run under os.tmpdir(), exports it
 * as TMPDIR and as GOODVIBES_TEST_TMP_ROOT, and removes it when the run ends,
 * so a run that fails or is interrupted leaves one directory behind at worst
 * (reclaimed by the one-hour sweep) instead of thousands of loose ones. Plain
 * `bun test` has no runner, so it falls back to its own directory under
 * os.tmpdir(); `bun test` never runs exit hooks, so that one is reclaimed by
 * the same sweep on a later run.
 */
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const TEST_TMP_ROOT_ENV = 'GOODVIBES_TEST_TMP_ROOT';
export const RUN_TMP_PREFIX = 'goodvibes-testrun-';
export const PLAIN_TMP_PREFIX = 'goodvibes-plaintest-';
export const STALE_RUN_MS = 60 * 60 * 1000;

/**
 * Remove directories under `root` named `prefix*` that were last modified more
 * than `maxAgeMs` ago. Best effort; never touches other names, symlinks, or a
 * directory carrying `preserveMarker` or for which `preserve` returns true.
 */
export function sweepStaleTmpDirs(root: string, prefix: string, maxAgeMs: number = STALE_RUN_MS, options: {
  readonly preserveMarker?: string;
  readonly preserve?: (directory: string) => boolean;
} = {}): void {
  if (!prefix || /[\\/\0]/.test(prefix)) throw new Error('Invalid sweep prefix');
  let names: string[];
  try { names = readdirSync(root); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(root, name);
    try {
      const entry = lstatSync(path);
      if (!entry.isDirectory() || Date.now() - entry.mtimeMs <= maxAgeMs) continue;
      if (options.preserveMarker !== undefined && existsSync(join(path, options.preserveMarker))) continue;
      if (options.preserve?.(path)) continue;
      rmSync(path, { recursive: true, force: true });
    } catch { /* vanished, or an inspector failed: keep it */ }
  }
}

/**
 * Names the process that owns a temp root (the runner's run root or a plain-`bun test` root), so another run's
 * sweep keeps it while that process lives, however long ago its last directory was made.
 */
export const TEMP_ROOT_OWNER_FILE = '.owner-pid';

/** True when the directory's recorded owner process is still running. A missing or unreadable record is not an owner. */
export function tempRootOwnerAlive(directory: string): boolean {
  try {
    const pid = Number(readFileSync(join(directory, TEMP_ROOT_OWNER_FILE), 'utf8').trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

let fallbackRoot: string | undefined;

/** The directory this process's temp dirs go under: the runner's, else its own. */
export function testTempRoot(): string {
  const supplied = process.env[TEST_TMP_ROOT_ENV];
  if (supplied) return supplied;
  if (!fallbackRoot) {
    sweepStaleTmpDirs(tmpdir(), PLAIN_TMP_PREFIX, STALE_RUN_MS, { preserve: tempRootOwnerAlive });
    fallbackRoot = realpathSync(mkdtempSync(join(tmpdir(), PLAIN_TMP_PREFIX)));
    writeFileSync(join(fallbackRoot, TEMP_ROOT_OWNER_FILE), String(process.pid));
  }
  return fallbackRoot;
}

/** A fresh directory `<prefix>-XXXXXX` under the run's temp root. */
export function makeTestTempDir(prefix: string): string {
  if (!prefix || prefix === '.' || prefix === '..' || /[\\/\0]/.test(prefix)) throw new Error('Test temp prefix must be a single nonempty path component');
  return mkdtempSync(join(testTempRoot(), `${prefix}-`));
}
