import { copyFileSync, lstatSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeTreeSync } from '@goodvibes/sandbox';
import { unquoteGitName } from './hunk-patch.ts';
import {
  CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  createTempCheckpointIndexDir,
  execHardenedGit,
  type GitExecOptions,
  type VcsContainmentOptions,
} from './index.ts';

/** Git takes any bytes as a name. One that is not UTF-8 has lost some of them by the time it is a string. */
export function isDamagedName(name: string): boolean {
  return name.includes('\ufffd');
}

/** The names a Git command lists, byte for byte. Of more than 32 MB of names the rest is missing. */
export async function listNameBytes(cwd: string, args: readonly string[], c: VcsContainmentOptions): Promise<Buffer[]> {
  // In quotes Git writes every byte outside of ASCII as a number, so none is lost on the way here.
  const res = await execHardenedGit(cwd, ['-c', 'core.quotepath=true', '--literal-pathspecs', ...args], {
    ...c,
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  });
  if (!res.ok && !res.truncated) throw new Error(`git could not list the files: ${res.stderr.trim()}`);
  const lines = res.stdout.split('\n');
  lines.pop(); // Empty, or a name that was cut.
  return lines.map((line) => unquoteGitName(line) ?? Buffer.from(line, 'utf8'));
}

/** The first `count` parts of a path. */
function firstParts(name: Buffer, count: number): Buffer {
  let end = -1;
  for (let i = 0; i < count; i += 1) {
    end = name.indexOf('/', end + 1);
    if (end < 0) return name;
  }
  return name.subarray(0, end);
}

/** The names of files or folders of the project as they are in Git. Damaged ones are found by what they look like. */
export async function findNameBytes(cwd: string, paths: readonly string[], c: VcsContainmentOptions): Promise<Buffer[]> {
  if (!paths.some(isDamagedName)) return paths.map((path) => Buffer.from(path, 'utf8'));
  const known = await listNameBytes(cwd, ['ls-files', '--cached', '--others', '--exclude-standard'], c);
  if ((await execHardenedGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], c)).ok) {
    known.push(...await listNameBytes(cwd, ['ls-tree', '-r', '--name-only', 'HEAD'], c));
  }
  return paths.map((path) => {
    const own = Buffer.from(path, 'utf8');
    if (!isDamagedName(path)) return own;
    const depth = path.split('/').length;
    const found = new Map<string, Buffer>();
    for (const name of known) {
      const part = firstParts(name, depth);
      if (part.toString('utf8') === path) found.set(part.toString('latin1'), part);
    }
    if (found.size > 1 && !found.has(own.toString('latin1'))) {
      throw new Error(`The names of several files look like "${path}", because they are not in UTF-8. Rename them first.`);
    }
    return found.size === 1 ? [...found.values()][0]! : own;
  });
}

/** Runs a Git command on files of these names, whatever they are. `where` belongs at the end of its arguments. */
export async function onNames<T>(
  cwd: string,
  names: readonly Buffer[],
  c: VcsContainmentOptions,
  run: (where: readonly string[], opts: GitExecOptions) => Promise<T>,
): Promise<T> {
  const texts = names.map((name) => name.toString('utf8'));
  if (texts.every((text, i) => Buffer.from(text, 'utf8').equals(names[i]!))) return run(['--', ...texts], c);
  const dir = await createTempCheckpointIndexDir(cwd, c);
  try {
    const list = join(dir, 'names');
    writeFileSync(list, joinNames(names));
    return await run([`--pathspec-from-file=${list}`, '--pathspec-file-nul'], { ...c, extraRwBinds: [dir] });
  } finally {
    removeTreeSync(dir);
  }
}

/** Names for Git's `--pathspec-file-nul`. */
export function joinNames(names: readonly Buffer[]): Buffer {
  return Buffer.concat(names.flatMap((name) => [name, Buffer.from([0])]));
}

/** Moves a file or link, also to another disk. */
export function moveFile(from: string | Buffer, to: string | Buffer): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    if (lstatSync(from).isSymbolicLink()) symlinkSync(readlinkSync(from, 'buffer'), to);
    else copyFileSync(from, to);
    rmSync(from);
  }
}
