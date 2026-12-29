import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CommitOutcome } from '@goodvibes/contracts';
import { inDataFolder, isProcessRunning, type CommitHooks } from '@goodvibes/sandbox';
import { listGit, nameText } from './file-names.ts';
import type { VcsContainmentOptions } from './index.ts';

/** What is written down about the last commit in a worktree, for the service that comes after this one if it ends meanwhile. */
export interface CommitNote {
  readonly id: string;
  readonly startedAt: number;
  /** The commit before it. */
  readonly parent: string | null;
  readonly hooks: CommitHooks;
  /** The folder of the hooks that run around it. */
  readonly runFolder?: string | undefined;
  /** The process that makes it, and the tree it is about when that is not all that is staged. */
  readonly git?: string | undefined;
  readonly meant?: string | undefined;
  readonly outcome?: CommitOutcome | undefined;
  /** Nothing was committed because GoodVibes ended. When it is asked for again, it is made. */
  readonly isCutOff?: boolean | undefined;
  /** What `meant` was, when GoodVibes ended before what the hooks have changed could be taken out of the index. */
  readonly leftTree?: string | undefined;
}

/** So long the service also knows its answer to a call that is sent again. */
const KEPT_MS = 24 * 60 * 60_000;

const folder = (): string => inDataFolder('commits');
const fileOf = (gitDir: string): string => join(folder(), `${createHash('sha256').update(gitDir).digest('hex').slice(0, 32)}.json`);

export function readCommitNote(gitDir: string): CommitNote | undefined {
  try {
    return JSON.parse(readFileSync(fileOf(gitDir), 'utf8')) as CommitNote;
  } catch {
    return undefined;
  }
}

export function writeCommitNote(gitDir: string, note: CommitNote): void {
  try {
    const file = fileOf(gitDir);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(`${file}.new`, JSON.stringify(note), { mode: 0o600 });
    renameSync(`${file}.new`, file);
  } catch {
    // The commit is made all the same.
  }
}

export function forgetOldCommitNotes(): void {
  try {
    for (const entry of readdirSync(folder())) {
      const file = join(folder(), entry);
      if (Date.now() - statSync(file).mtimeMs > KEPT_MS) rmSync(file);
    }
  } catch {
    // There are none yet.
  }
}

export const isStillCommitting = ({ git }: CommitNote): boolean => git !== undefined && isProcessRunning(git);

/** The date the commit of a note gets, as Git takes it. Together with the commit before it, it is found again by that. */
export function commitDate(startedAt: number): string {
  const minutes = -new Date(startedAt).getTimezoneOffset();
  const two = (value: number): string => String(value).padStart(2, '0');
  const zone = `${minutes < 0 ? '-' : '+'}${two(Math.floor(Math.abs(minutes) / 60))}${two(Math.abs(minutes) % 60)}`;
  return `@${Math.floor(startedAt / 1000)} ${zone}`;
}

/** The commit of a note, wherever its branch has gone since. */
export async function findCommitOf(
  cwd: string,
  { startedAt, parent }: CommitNote,
  c: VcsContainmentOptions,
): Promise<{ readonly sha: string; readonly summary: string } | undefined> {
  const seconds = String(Math.floor(startedAt / 1000));
  let found: { readonly sha: string; readonly summary: string } | undefined;
  try {
    await listGit(cwd, ['log', '--reflog', `--max-age=${seconds}`, '--format=%H%x00%P%x00%ct%x00[%h] %s', 'HEAD'], c, (line) => {
      const [sha = '', parents = '', date, summary = ''] = line.split('\0');
      if (!found && date === seconds && parents.split(' ')[0] === (parent ?? '')) found = { sha, summary: nameText(summary) };
    }, '\n');
  } catch (err) {
    // Without a commit before it there may be none at all.
    if (parent) throw err;
  }
  return found;
}
