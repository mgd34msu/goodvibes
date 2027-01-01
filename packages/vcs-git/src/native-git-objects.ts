/**
 * What GoodVibes does in a Git folder itself. Every reply waits for its checkpoint, and to start Git takes longer than all
 * of this. In a repository that is out of the ordinary, or when something fails, nothing is done and the caller asks Git.
 * `gitFolder` is the one that all worktrees of a repository share, see `sharedGitFolder`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, futimesSync, lstatSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { openFolder, openInPlace, TO_READ, writeAllSync, writeOut, type HeldFolder } from '@goodvibes/sandbox';
import { discoverRepoLayout, keepsFilesAsUsual, readHashSize, sharedGitFolder } from './hardening.ts';
import { readAndClose } from './file-handles.ts';

const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
/** Git clears away the ones that were left behind. */
const UNFINISHED = 'tmp_obj_';
const INHERITS_GROUP = 0o2000;

function attempt<T>(work: () => T): T | undefined {
  try {
    return work();
  } catch {
    return undefined;
  }
}

const textIn = (path: string): string => attempt(() => readAndClose(openInPlace(path)))?.toString('utf8') ?? '';

/** The commit that the text of a file for a branch or the like names. */
const commitIn = (text: string): string | undefined => /^([0-9a-f]{40}|[0-9a-f]{64})\s*$/.exec(text)?.[1];

/** What is checked out around a folder. Undefined when only Git can say it. */
export function readHead(folder: string): {
  /** `refs/heads/…`. Undefined when no branch is checked out. */
  readonly branch: string | undefined;
  /** Undefined when only Git can say it, as for a branch that has no file of its own, or no commit yet. */
  readonly commit: string | undefined;
} | undefined {
  const { gitDir } = discoverRepoLayout(folder);
  const gitFolder = sharedGitFolder(folder);
  if (gitDir === undefined || gitFolder === undefined || !keepsFilesAsUsual(gitFolder)) return undefined;
  const head = textIn(join(gitDir, 'HEAD'));
  const commit = commitIn(head);
  if (commit !== undefined) return { branch: undefined, commit };
  const branch = /^ref: (refs\/heads\/[^\0-\x20\x7f~^:?*[\\\ufffd]+)\n?$/.exec(head)?.[1];
  if (branch === undefined || branch.includes('..')) return undefined;
  const its = textIn(join(gitFolder, branch));
  // It can stand for another one.
  return its.startsWith('ref:') ? undefined : { branch, commit: commitIn(its) };
}

/** Whether new files in this repository need no other rights than those they get by themselves. */
const isOrdinary = (gitFolder: string): boolean =>
  keepsFilesAsUsual(gitFolder) && (lstatSync(join(gitFolder, 'objects')).mode & INHERITS_GROUP) === 0;

/** Goes down from a folder to one below, which is made where it is missing. */
function within<T>(folder: HeldFolder, [next, ...others]: readonly string[], work: (folder: HeldFolder) => T): T {
  if (next === undefined) return work(folder);
  const below = folder.folder(next, 'make');
  try {
    return within(below, others, work);
  } finally {
    below.close();
  }
}

/** Git clears away what nobody needs only when it is old. So a file that is there already counts as new from now on. */
function renew(folder: HeldFolder, name: string): void {
  const fd = folder.open(name, TO_READ);
  try {
    const now = new Date();
    futimesSync(fd, now, now);
  } finally {
    closeSync(fd);
  }
}

/** Puts a file somewhere into the Git folder, unless there is one. It gets its name only when it is whole. */
function put(gitFolder: string, folders: readonly string[], name: string, unfinished: string, content: () => Uint8Array, mode: number): 'made' | 'was there' {
  const top = openFolder(gitFolder);
  try {
    return within(top, folders, (folder) => {
      if (folder.has(name)) {
        renew(folder, name);
        return 'was there';
      }
      const bytes = content();
      const fd = folder.open(unfinished, NEW_FILE, mode);
      try {
        try {
          writeAllSync(fd, bytes);
          writeOut(fd);
        } finally {
          closeSync(fd);
        }
        folder.rename(unfinished, name);
      } catch (err) {
        folder.removeNow(unfinished);
        throw err;
      }
      return 'made';
    });
  } finally {
    top.close();
  }
}

/** Stores something small, and returns its name. */
export function storeObject(gitFolder: string | undefined, kind: 'blob' | 'commit' | 'tree', content: Uint8Array): string | undefined {
  return attempt(() => {
    if (gitFolder === undefined || !isOrdinary(gitFolder)) return undefined;
    const bytes = Buffer.concat([Buffer.from(`${kind} ${content.length}\0`), content]);
    const sha = createHash(readHashSize(gitFolder) === 32 ? 'sha256' : 'sha1').update(bytes).digest('hex');
    put(gitFolder, ['objects', sha.slice(0, 2)], sha.slice(2), `${UNFINISHED}${randomBytes(6).toString('hex')}`, () => deflateSync(bytes), 0o444);
    return sha;
  });
}

export interface Signature {
  readonly name: string;
  readonly email: string;
  /** In whole seconds. */
  readonly at: number;
  /** How many minutes the clock here is ahead of UTC then. */
  readonly ahead: number;
}

/** Git changes a name that has something else at one of its ends, or one of the others anywhere. */
const isPlain = (text: string): boolean => /^[^\0-\x20.,:;<>"\\'](?:[^\0\n<>]*[^\0-\x20.,:;<>"\\'])?$/.test(text);

function signed({ name, email, at, ahead }: Signature): string {
  const minutes = Math.abs(ahead);
  return `${name} <${email}> ${at} ${ahead < 0 ? '-' : '+'}${String(Math.floor(minutes / 60) * 100 + (minutes % 60)).padStart(4, '0')}`;
}

/** Stores a commit as `git commit-tree -m` does, and returns its name. */
export function storeCommit(gitFolder: string | undefined, { tree, parents, message, author, committer }: {
  readonly tree: string;
  readonly parents: readonly string[];
  readonly message: string;
  readonly author: Signature;
  readonly committer: Signature;
}): string | undefined {
  if (![author.name, author.email, committer.name, committer.email].every(isPlain) || message === '' || message.includes('\0')) return undefined;
  return storeObject(gitFolder, 'commit', Buffer.from([
    `tree ${tree}`,
    ...parents.map((parent) => `parent ${parent}`),
    `author ${signed(author)}`,
    `committer ${signed(committer)}`,
    '',
    message.endsWith('\n') ? message : `${message}\n`,
  ].join('\n')));
}

interface NamedCommit {
  readonly ref: string;
  readonly commit: string;
}

/** Whether a ref certainly names the same commit still. One that Git has packed is not looked for. */
export const isRefStill = (gitFolder: string | undefined, { ref, commit }: NamedCommit): boolean =>
  gitFolder !== undefined && keepsFilesAsUsual(gitFolder) && commitIn(textIn(join(gitFolder, ref))) === commit;

/** Names a stored commit by a new ref of GoodVibes' own, but only as long as `before` is there. Returns whether it was done. */
export function addOwnRef(gitFolder: string | undefined, { ref, commit }: NamedCommit, before: NamedCommit | undefined): boolean {
  const name = basename(ref);
  return attempt(() => gitFolder !== undefined && isOrdinary(gitFolder)
    && (before === undefined || isRefStill(gitFolder, before))
    && put(gitFolder, dirname(ref).split('/'), name, `${name}.lock`, () => Buffer.from(`${commit}\n`), 0o666) === 'made') ?? false;
}
