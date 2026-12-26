import { existsSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { folderOfGitFolder } from '@goodvibes/sandbox';
import { listAllGit, nameText, textName } from './file-names.ts';
import type { VcsContainmentOptions } from './index.ts';
import { gitDirsBelow } from './submodules.ts';

/** A branch that was pushed. Git notes that with what it knows of the remote's branches (`logs/refs/remotes`). */
export interface NotedPush {
  /** The top of the worktree. */
  readonly folder: string;
  readonly remote: string;
  /** As the remote calls it. */
  readonly branch: string;
  /** No other push has the same. */
  readonly id: string;
}

interface Repository {
  readonly folder: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

/** The repository that a folder is in. Only to see quickly whether anything has changed there: Git makes its own checks. */
function repositoryAt(folder: string): Repository | undefined {
  for (let top = resolve(folder); ; top = dirname(top)) {
    const pointer = join(top, '.git');
    try {
      const gitDir = statSync(pointer).isDirectory() ? pointer : resolve(top, /^gitdir: (.+)$/m.exec(readFileSync(pointer, 'utf8'))?.[1] ?? '');
      if (existsSync(join(gitDir, 'HEAD'))) {
        const common = join(gitDir, 'commondir');
        return { folder: top, gitDir, commonDir: existsSync(common) ? resolve(gitDir, readFileSync(common, 'utf8').trim()) : gitDir };
      }
    } catch {
      // There is none here.
    }
    if (dirname(top) === top) return undefined;
  }
}

/** The clock by which a disk says when a file was changed can be a little behind. */
const CLOCK_BEHIND_MS = 20;
/** Some disks keep only every other second. */
const WHOLE_SECONDS_MS = 2000;
/** With more branches than this, Git looks through all of them instead of getting their names. */
const MANY = 1000;

/** Whether this has changed since then. False for what isn't there. */
async function isNewer(path: string, since: number): Promise<boolean> {
  try {
    const { mtimeMs } = await stat(path);
    return mtimeMs + (mtimeMs % 1000 === 0 ? WHOLE_SECONDS_MS : CLOCK_BEHIND_MS) >= since;
  } catch {
    return false;
  }
}

/** The branches of remotes that something has moved since then. The folder that such a branch lies in has changed too. */
async function movedBranches(folder: string, since: number): Promise<string[]> {
  const isChanged = await isNewer(folder, since);
  const entries = await readdir(folder, { withFileTypes: true }).catch((): Dirent[] => []);
  const found = await Promise.all(entries.map(async (entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return (await movedBranches(path, since)).map((name) => `${entry.name}/${name}`);
    return isChanged && !entry.name.endsWith('.lock') && await isNewer(path, since) ? [entry.name] : [];
  }));
  return found.flat();
}

/** Where Git keeps what it knows of the branches of a remote, as `remote.<name>.fetch` says. */
interface Rule {
  readonly remote: string;
  readonly there: string;
  readonly here: string;
}

/** None when Git is to keep no notes. */
async function readRules(folder: string, c: VcsContainmentOptions): Promise<readonly Rule[]> {
  const entries = await listAllGit(folder, ['config', '--null', '--get-regexp', String.raw`^(remote\..*\.fetch|core\.logallrefupdates)$`], c).catch((): string[] => []);
  const settings = entries.map((entry) => nameText(entry).split('\n'));
  if (/^(?:false|no|off|0)$/i.test(settings.findLast(([key]) => key === 'core.logallrefupdates')?.[1] ?? '')) return [];
  return settings.flatMap(([key = '', value = '']) => {
    const remote = /^remote\.(.+)\.fetch$/.exec(key)?.[1];
    const [there = '', here = ''] = value.replace(/^\+/, '').split(':');
    return remote && there && here ? [{ remote, there, here }] : [];
  });
}

/** What a name is on the other side of a rule, or undefined when the rule is not about it. */
function translate(name: string, from: string, to: string): string | undefined {
  const [head = '', tail] = from.split('*');
  if (tail === undefined) return name === from ? to : undefined;
  if (name.length < head.length + tail.length || !name.startsWith(head) || !name.endsWith(tail)) return undefined;
  return to.replace('*', () => name.slice(head.length, name.length - tail.length));
}

/**
 * What was pushed from the repository at a folder since then, and with `alsoSubmodules` from those in it, whoever has
 * done it and with what. Git is asked only when a branch of a remote has moved there.
 */
export async function findNotedPushes(
  folder: string,
  since: number,
  { alsoSubmodules = false, ...c }: VcsContainmentOptions & { readonly alsoSubmodules?: boolean | undefined } = {},
): Promise<readonly NotedPush[]> {
  const own = repositoryAt(folder);
  if (!own) return [];
  const submodules = alsoSubmodules ? gitDirsBelow(join(own.gitDir, 'modules')) : [];
  const found = await Promise.all([
    readNotes(own.commonDir, () => own.folder, since, c),
    ...submodules.map((gitDir) => readNotes(gitDir, () => folderOfGitFolder(gitDir), since, c)),
  ]);
  return found.flat();
}

async function readNotes(commonDir: string, findFolder: () => string | null, since: number, c: VcsContainmentOptions): Promise<readonly NotedPush[]> {
  const moved = await isNewer(join(commonDir, 'reftable', 'tables.list'), since)
    ? ['--remotes']
    : (await movedBranches(join(commonDir, 'refs', 'remotes'), since)).map((name) => `refs/remotes/${textName(name)}`);
  const folder = moved.length > 0 ? findFolder() : null;
  if (folder === null) return [];
  const [lines, rules] = await Promise.all([
    listAllGit(folder, ['log', '--walk-reflogs', '--date=unix', '--format=%gD %H %gs', ...(moved.length > MANY ? ['--remotes'] : moved), '--'], c, '\n'),
    readRules(folder, c),
  ]);
  const second = Math.floor(since / 1000);
  const place = realpathSync(commonDir);
  return lines.flatMap((line) => {
    const [, ref, at, commit] = /^(refs\/remotes\/.+)@\{(\d+)\} (\w+) update by push$/.exec(line) ?? [];
    if (!ref || Number(at) < second) return [];
    for (const { remote, there, here } of rules) {
      const branch = translate(nameText(ref), here, there);
      if (branch?.startsWith('refs/heads/')) {
        return [{ folder, remote, branch: branch.slice('refs/heads/'.length), id: `${place}\0${ref}\0${at}\0${commit}` }];
      }
    }
    return [];
  });
}

/** Whether Git notes it when this branch of a remote is pushed. It doesn't where that is only an address, or the settings say so. */
export async function isPushNoted(folder: string, remote: string, branch: string, c: VcsContainmentOptions = {}): Promise<boolean> {
  return (await readRules(folder, c)).some((rule) => rule.remote === remote && translate(`refs/heads/${branch}`, rule.there, rule.here) !== undefined);
}
