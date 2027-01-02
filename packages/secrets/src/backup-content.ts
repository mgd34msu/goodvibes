/*
 * What of a home folder is in a backup: the databases, the files and folders GoodVibes keeps for the user, and the folders
 * that agents, plugins and other programs work in. What is left out on purpose is named with its reason.
 */
import {
  accessSync, constants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync, type Stats,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as othersFirst } from 'node:timers/promises';
import { z } from 'zod';
import { hasUnfinishedName, HOME_REPLACEMENT_NAMES, isProcessRunning, realPath } from '@goodvibes/sandbox';
import { roomForEntry, validateAndNormalizeTarPath, type ArchiveEntry } from './backup-archive.ts';

/** What GoodVibes works with all the time. A backup has a copy of each that was made in one go. */
export const LIVE_DATABASES = ['goodvibes.db', 'decisions.db', 'usage.db'] as const;

export const DURABLE_HOME_FILES: readonly string[] = [
  'providers.json', 'mcp-tool-pins.json', 'calibration.json', 'gate-calibration.json',
  'context-window-overrides.json', 'plugin-trust.json', 'plugin-skill-bundles.json',
  'headless-intake-journal.json', 'bookmarks.json', 'cli-history.json', 'worktree-folds.json', 'keybindings.json',
  'hosts.json', 'managed-policy.json', 'acp-accounts.json', 'program-models.json', 'usage-view.json', 'plugin-builds.json',
  'credential-pool.json', 'opencode-mcp-servers.json', 'desktop-hosts.json', 'window-state.json',
];

/** The home folders of the commands that plugins and hook packs run. */
const PLUGIN_HOMES = 'plugin-homes';
/** The folders that conversations and contracts have of a project for themselves. What is not committed is nowhere else. */
const WORKTREES = 'worktrees';
/** The folder of the assistant, and the files for it that haven't come whole from another computer. */
const ASSISTANT = 'assistant';
const COMING_FOR_ASSISTANT = 'assistant-incoming';
/** The profiles of the agent's browser, with the sign-ins. */
const BROWSER = 'browser';
/** The profiles of the accounts of other programs, where they are in the home folder. */
const PROGRAM_PROFILES: readonly string[] = ['profiles', 'providers'];
const CODE_INDEXES = 'code-indexes';

/** What programs work in. They make links as they like, and have folders that they fill again. */
const WORKED_IN: readonly string[] = [PLUGIN_HOMES, WORKTREES, ASSISTANT, BROWSER, ...PROGRAM_PROFILES, 'ssh-workspace'];

/** What is attached to conversations: a folder for each, and one for the pictures and PDFs that tools gave the model. */
const ATTACHMENTS = 'attachments';
const SEEN = 'seen';
/** The files of mails that were looked at since the service started. */
const MAIL = 'mail';
/** Dictations that are in no message yet: those of the service, and those of the desktop app. */
const DICTATIONS: readonly string[] = ['voice-recordings', 'dictation'];
/** Files that GoodVibes was writing to when it ended, as they were and as they were to be. */
const FILE_CHANGES = 'file-changes';

export const DURABLE_HOME_DIRS: readonly string[] = [
  'compaction-snapshots', 'ecosystem', 'skills', 'saved-blocks', 'themes', 'archives', 'opened-files', 'unsent-images', 'being-written',
  'unsent-mails', 'cli-history', 'models', FILE_CHANGES, ATTACHMENTS, COMING_FOR_ASSISTANT, ...DICTATIONS, ...WORKED_IN,
];

/** What a version that was undone has left beside a database, with what the version now has no place for. */
export const isKeptDatabase = (name: string): boolean => /^(?:goodvibes|decisions|usage)\.db\.from-[\w.-]+$/.test(name);

/** What was put aside because it could not be read: a damaged database as it was, or a small file of the terminal or the desktop app. */
const isDamaged = (name: string): boolean =>
  /^(?:(?:goodvibes|decisions|usage)\.db|(?:bookmarks|cli-history|worktree-folds|hosts)\.json)\.corrupt\.[\w.-]+$|^desktop-hosts\.json\.unreadable(?:-\d+)?$/.test(name);

const FORBIDDEN_TOP_LEVEL_NAMES: ReadonlySet<string> = new Set([
  'daemon.json', 'lifecycle.json', 'locks', 'cache', 'backups', ...HOME_REPLACEMENT_NAMES,
]);

/** What no backup holds, whoever has made it: it belongs to the installation that runs, or to its key. */
export function isForbiddenHomePath(path: string): boolean {
  const first = (path.split('/')[0] ?? '').toLowerCase();
  return FORBIDDEN_TOP_LEVEL_NAMES.has(first) || /^(?:owner\.|secrets\.)/.test(first) || /\.gvbackup$/i.test(path);
}

const MADE_AGAIN = 'GoodVibes makes it again';
const FETCHED_AGAIN = 'GoodVibes fetches it again';
const IS_CACHE = 'it is a cache';
const HOLDS_LOGS = 'it only holds logs';
const IS_FOR_GIT = 'it only holds what Git needs while it runs';
const IS_ABOUT_COMMITS = 'it only says how the last commits went';
const LEFT_OUT_AT_THE_TOP: ReadonlyMap<string, string> = new Map([
  ['cache', FETCHED_AGAIN],
  [CODE_INDEXES, MADE_AGAIN],
  // The settings of Git as the sandbox shows them, and what makes the next checkpoint quick.
  ['git-identity', MADE_AGAIN],
  ['git-on-path', MADE_AGAIN],
  ['checkpoint-indexes', MADE_AGAIN],
  // The names in the folders above a project, for a Bun that may not list them.
  ['bun-lists', MADE_AGAIN],
  ['backups', 'a backup does not hold other ones'],
  ['plugin-logs', HOLDS_LOGS],
  ['logs', HOLDS_LOGS],
  ['unexpected-errors.json', HOLDS_LOGS],
  ['temp', 'it only holds what conversations have in /tmp'],
  ['new-files', 'it only holds what commands make while they run'],
  ['git-work', IS_FOR_GIT],
  ['git-filters', IS_FOR_GIT],
  ['commit-hooks', IS_FOR_GIT],
  ['commits', IS_ABOUT_COMMITS],
  ['begun-commits', IS_ABOUT_COMMITS],
  ['saved-chats', 'it only holds files that are made of chats until they are fetched, and the chats are in the backup'],
  ['handoffs', 'it only holds what is packed of chats that move to another computer, and the chats are in the backup'],
]);

/** Belongs to the installation that runs, not to what the user has. The keys and passwords are in the backup another way. */
const isOfThisInstallation = (name: string): boolean =>
  /^(?:owner\.|secrets\.|daemon\.json$|lifecycle\.json$|locks$|tmp$|runtime$|desktop-instance\.sock$|\.salvage-staging-)/i.test(name)
  || /-(?:wal|shm|journal)$|\.lock\.sqlite$/.test(name)
  || /\.tmp(?:$|[.-])/.test(name)
  || HOME_REPLACEMENT_NAMES.includes(name)
  || isStageFolder(name);

/** Where the copies of the databases lie until they are in the backup. The number is the one of the process. */
const STAGE_FOLDER = /^\.goodvibes-backup-(\d+)-[0-9a-f]+$/;
export const stageFolderName = (random: string): string => `.goodvibes-backup-${process.pid}-${random}`;
export const isStageFolder = (name: string): boolean => STAGE_FOLDER.test(name);
export const processOfStage = (name: string): number | undefined => {
  const pid = STAGE_FOLDER.exec(name)?.[1];
  return pid === undefined ? undefined : Number(pid);
};

/** What programs fill again by themselves. */
const CACHE_NAMES: ReadonlySet<string> = new Set(['.cache', '__pycache__']);
/** The same in a home folder. */
const CACHES: ReadonlySet<string> = new Set([
  'Library/Caches', '.npm/_cacache', '.yarn/cache', '.yarn/berry/cache', '.bun/install/cache', '.cargo/registry/cache',
  '.gradle/caches', 'go/pkg/mod/cache',
]);
/** In a profile of Chromium they are called `Cache`, `Code Cache`, `GPUCache`, `CacheStorage` and so on. */
const BROWSER_CACHE = /^profiles\/[^/]+\/.*cache(?:storage)?$/i;
/** What a browser has only while it runs. With the lock of another computer it would not start. */
const OF_RUNNING_BROWSER = /^(?:Singleton(?:Lock|Cookie|Socket)|DevToolsActivePort)$/;
/** Programs mark a folder as a cache with this file, see https://bford.info/cachedir/. */
const CACHE_TAG = 'CACHEDIR.TAG';
/** What a project needs of others. Python marks such a folder with a file. */
const INSTALLED = 'node_modules';
const PYTHON_TAG = 'pyvenv.cfg';
const FILLED_AGAIN = 'package managers fill it again';

/** Why a folder that a program works in stays out, if it does. `inTop` is its path without the folder that links stay in. */
function whyNotWholeFolder(path: string, inTop: string): string | undefined {
  const [top = ''] = path.split('/', 1);
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (CACHE_NAMES.has(name) || (top === PLUGIN_HOMES && CACHES.has(inTop)) || (top === BROWSER && BROWSER_CACHE.test(inTop))) return IS_CACHE;
  if ((top === WORKTREES || top === ASSISTANT) && name === INSTALLED) return FILLED_AGAIN;
  if (path === 'profiles/antigravity/program') return 'GoodVibes can fetch this program again';
  return undefined;
}

/** What was cut off while it was written: a file of a mail, or one of a conversation. */
const isUnfinished = (path: string): boolean => (path.startsWith('opened-files/') && hasUnfinishedName(path))
  || /^attachments\/[^/]+\/(?:unfinished-.*|seen-[0-9a-f]+\.new)$/s.test(path);

export const LeftOutSchema = z.object({
  path: z.string(),
  /** Says it about the file or folder as "it", or in general. */
  reason: z.string(),
});
export type LeftOut = Readonly<z.infer<typeof LeftOutSchema>>;

const LinkSchema = z.object({ path: z.string().min(1), target: z.string().min(1) });
type Link = Readonly<z.infer<typeof LinkSchema>>;

/** Two names of one file. */
const SameFileSchema = z.object({ path: z.string().min(1), as: z.string().min(1) });
type SameFile = Readonly<z.infer<typeof SameFileSchema>>;

/**
 * An archive holds only files and folders, so everything else is in its first file. Backups of 4.4.0 and older have none of
 * it, and these versions don't look at it.
 */
export const ManifestSchema = z.object({
  /** How much is in the archive at most, unless files grew while it was made. */
  bytes: z.number().int().nonnegative().optional(),
  links: z.array(LinkSchema).default([]),
  sameFiles: z.array(SameFileSchema).default([]),
  /** The names in the archive that stand for another one, because it has a backslash. */
  escapedPaths: z.array(z.string()).default([]),
  leftOut: z.array(LeftOutSchema).default([]),
});
export type Manifest = z.infer<typeof ManifestSchema>;

/** 4.4.0 and older take no backup with a folder `worktrees`, so it has another name in the archive. */
const WORKTREES_IN_ARCHIVE = 'worktrees-from-backup';
const renamed = (path: string, from: string, to: string): string =>
  (path === from || path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path);

/** Older versions take no backup that has a name with a backslash. */
const escapeName = (path: string): string => path.replaceAll('%', '%25').replaceAll('\\', '%5C');
const unescapeName = (path: string): string => path.replaceAll('%5C', '\\').replaceAll('%25', '%');

/** What a file of an archive is called in the home folder. */
export function nameInHome(stored: string, { escapedPaths }: Pick<HomeContent, 'escapedPaths'>): string {
  const name = process.platform !== 'win32' && escapedPaths.includes(stored) ? unescapeName(stored) : stored;
  return renamed(name, WORKTREES_IN_ARCHIVE, WORKTREES);
}

export interface HomeContent {
  readonly databases: readonly string[];
  readonly entries: readonly ArchiveEntry[];
  /** The names of the files, as they are in the home folder. */
  readonly files: readonly string[];
  /** The databases of the search in the code, which are in use as well. */
  readonly codeIndexes: readonly string[];
  readonly links: readonly Link[];
  readonly sameFiles: readonly SameFile[];
  readonly escapedPaths: readonly string[];
  readonly leftOut: readonly LeftOut[];
  readonly bytes: number;
}

const whyUnreadable = (err: unknown): string => `it could not be read (${err instanceof Error ? err.message : String(err)})`;
const modeOf = (there: Stats): number => ((there.mode & 0o100) !== 0 ? 0o700 : 0o600);
const isInside = (path: string, folder: string): boolean => path === folder || path.startsWith(`${folder}${sep}`);

class Content implements HomeContent {
  readonly databases: string[] = [];
  readonly entries: ArchiveEntry[] = [];
  readonly files: string[] = [];
  readonly codeIndexes: string[] = [];
  readonly links: Link[] = [];
  readonly sameFiles: SameFile[] = [];
  readonly escapedPaths: string[] = [];
  readonly leftOut: LeftOut[] = [];
  bytes = 0;
  /** Of the files that have more names than one: the same picture can be in more conversations than one. */
  private readonly firstNames = new Map<string, string>();

  constructor(private readonly home: string) {}

  leave(path: string, reason: string): void {
    this.leftOut.push({ path, reason });
  }

  private nameInArchive(path: string, bytes: number): string {
    const plain = renamed(path, WORKTREES, WORKTREES_IN_ARCHIVE);
    const name = plain.includes('\\') ? escapeName(plain) : plain;
    if (name !== plain) this.escapedPaths.push(name);
    this.bytes += roomForEntry(`home/${name}`, bytes);
    return `home/${validateAndNormalizeTarPath(name, false)}`;
  }

  /** What can't be read is known before the list of what is left out goes into the backup. */
  private isReadable(path: string, how: number): boolean {
    try {
      accessSync(join(this.home, ...path.split('/')), how);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.leave(path, whyUnreadable(err));
      return false;
    }
  }

  file(path: string, there: Stats, folder: string): void {
    if (!this.isReadable(path, constants.R_OK)) return;
    if (there.nlink > 1 && path.startsWith(`${ATTACHMENTS}/`)) {
      const id = `${there.dev}:${there.ino}`;
      const as = this.firstNames.get(id);
      if (as !== undefined) {
        this.sameFiles.push({ path, as });
        return;
      }
      this.firstNames.set(id, path);
    }
    this.entries.push({ type: 'file', path: this.nameInArchive(path, there.size), mode: modeOf(there), file: join(this.home, ...path.split('/')), folder });
    this.files.push(path);
  }

  link(path: string, target: string): void {
    this.links.push({ path, target });
    this.bytes += roomForEntry(path, Buffer.byteLength(target));
  }

  /** The same place by its real path if it lies in `top`: a program that was started through a link knows the folder by that one. */
  private inRealFolder(path: string, top: string): string {
    if (isInside(path, top)) return path;
    try {
      const real = join(realPath(dirname(path)), basename(path));
      return isInside(real, top) ? real : path;
    } catch {
      return path;
    }
  }

  /** A link comes along when it stays in the folder. Programs may have made any link where they work. */
  private addLink(path: string, link: string, top: string, mayLeadOut: boolean): void {
    const target = readlinkSync(link);
    const lexical = this.inRealFolder(resolve(dirname(link), target), top);
    let actual = lexical;
    try {
      actual = realPath(link);
    } catch {
      // It leads nowhere now.
    }
    const staysIn = isInside(lexical, top) && isInside(actual, top);
    if (!staysIn && !mayLeadOut) this.leave(path, `it is a link to "${target}", which is somewhere else`);
    // The home folder may lie somewhere else once the backup has been imported.
    else this.link(path, isAbsolute(target) && isInside(lexical, top) ? relative(dirname(link), lexical) || '.' : target);
  }

  /** Everything in a folder. `top` is the one that links may not lead out of; `isWorkedIn` when programs write to it. */
  async folder(path: string, top: string, isWorkedIn: boolean): Promise<void> {
    await othersFirst();
    const at = join(this.home, ...path.split('/'));
    const inTop = relative(top, at).split(sep).join('/');
    const why = isWorkedIn ? whyNotWholeFolder(path, inTop) : undefined;
    if (why !== undefined) return this.leave(path, why);
    if (!this.isReadable(path, constants.R_OK | constants.X_OK)) return;
    let names: string[];
    try {
      names = readdirSync(at).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.leave(path, whyUnreadable(err));
      return;
    }
    if (isWorkedIn && inTop !== '' && names.includes(CACHE_TAG)) return this.leave(path, IS_CACHE);
    if (/^(?:worktrees|assistant)\//.test(path) && names.includes(PYTHON_TAG)) return this.leave(path, FILLED_AGAIN);
    if (names.length === 0) this.entries.push({ type: 'directory', path: this.nameInArchive(path, 0), mode: 0o700 });
    for (const name of names) {
      const childPath = `${path}/${name}`;
      const child = join(at, name);
      const there = lstatSync(child, { throwIfNoEntry: false });
      if (!there) {
        // Either it has just been deleted, or its name isn't text.
        if (name.includes('\uFFFD')) this.leave(childPath, 'its name is not text');
      } else if (/\.gvbackup$/i.test(name)) {
        this.leave(childPath, 'a backup does not hold other ones');
      } else if (isUnfinished(childPath)) {
        this.leave(childPath, 'it was cut off before it was whole');
      } else if (path.startsWith(`${BROWSER}/`) && OF_RUNNING_BROWSER.test(name)) {
        // The next browser makes its own.
      } else if (there.isDirectory()) {
        await this.folder(childPath, top, isWorkedIn);
      } else if (there.isFile()) {
        this.file(childPath, there, top);
      } else if (there.isSymbolicLink()) {
        this.addLink(childPath, child, top, isWorkedIn);
      } else {
        this.leave(childPath, 'it is neither a file nor a folder');
      }
    }
  }

  /** The folders of the conversations, after the one of the pictures and PDFs that they share. */
  async attachments(): Promise<void> {
    const folders = readdirSync(join(this.home, ATTACHMENTS), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map(({ name }) => name);
    for (const name of folders.sort((a, b) => Number(b === SEEN) - Number(a === SEEN))) {
      const path = `${ATTACHMENTS}/${name}`;
      if (name === MAIL) this.leave(path, FETCHED_AGAIN);
      else await this.folder(path, join(this.home, ATTACHMENTS, name), false);
    }
  }
}

/** Looks through a home folder, whose path has no links in it. Nothing of it is read before the backup is written. */
export async function lookThroughHome(home: string, withCodeIndexes: boolean): Promise<HomeContent> {
  const content = new Content(home);
  for (const name of readdirSync(home).sort()) {
    const there = lstatSync(join(home, name), { throwIfNoEntry: false });
    const isPutAside = isKeptDatabase(name) || isDamaged(name);
    if (!there || (isOfThisInstallation(name) && !isPutAside)) continue;
    const isWantedFolder = DURABLE_HOME_DIRS.includes(name) || (withCodeIndexes && name === CODE_INDEXES);
    const isDatabase = LIVE_DATABASES.some((database) => database === name);
    const isWantedFile = isDatabase || DURABLE_HOME_FILES.includes(name) || isPutAside;
    if ((isWantedFolder || isWantedFile) && there.isSymbolicLink()) {
      if (isDatabase) throw new Error(`"${join(home, name)}" is a link. A backup needs the database itself there.`);
      content.leave(name, `it is a link to "${readlinkSync(join(home, name))}", which is somewhere else`);
    } else if (isWantedFile && there.isFile()) {
      if (isDatabase) content.databases.push(name);
      else content.file(name, there, home);
    } else if (!isWantedFolder || !there.isDirectory()) {
      content.leave(name, LEFT_OUT_AT_THE_TOP.get(name)
        ?? (/\.gvbackup$/i.test(name) ? LEFT_OUT_AT_THE_TOP.get('backups')!
          : /\.db\.rollback-backup/.test(name) ? 'it is a copy from before the last update' : 'GoodVibes does not know it'));
    } else if (name === ATTACHMENTS) {
      await content.attachments();
    } else if (name === CODE_INDEXES) {
      for (const entry of readdirSync(join(home, name), { withFileTypes: true }).filter((there) => there.isFile())) {
        const path = `${name}/${entry.name}`;
        if (entry.name.endsWith('.sqlite')) content.codeIndexes.push(path);
        else if (!/-(?:wal|shm|journal)$/.test(entry.name)) content.file(path, lstatSync(join(home, name, entry.name)), join(home, name));
      }
    } else if (name === PLUGIN_HOMES) {
      for (const entry of readdirSync(join(home, name), { withFileTypes: true })) {
        if (entry.isDirectory()) await content.folder(`${name}/${entry.name}`, realPath(join(home, name, entry.name)), true);
      }
    } else if (name === FILE_CHANGES) {
      // Those that go on now are whole in a moment.
      for (const entry of readdirSync(join(home, name)).sort()) {
        if (!isProcessRunning(entry)) await content.folder(`${name}/${entry}`, join(home, name), false);
      }
    } else {
      await content.folder(name, join(home, name), WORKED_IN.includes(name));
    }
  }
  return content;
}

const WHOLE_FOLDERS: readonly RegExp[] = [
  /^(?:plugin-homes|skills|worktrees)\/[^/]+$/,
  /^(?:ecosystem|browser|profiles|providers)\/[^/]+\/[^/]+$/,
];

/**
 * The folders of a prepared import that take the place of the ones there with everything in them: the home folder of a
 * plugin, a plugin, a skill, a worktree, a profile of a program. A mix of two versions of one would neither work nor match
 * what the user has trusted.
 */
export function wholeFoldersIn(stagedHomeDir: string): readonly string[] {
  const found: string[] = [];
  const walk = (path: string, depth: number): void => {
    for (const entry of readdirSync(join(stagedHomeDir, path), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const child = path === '' ? entry.name : `${path}/${entry.name}`;
      if (WHOLE_FOLDERS.some((form) => form.test(child))) found.push(child);
      else if (depth < 3) walk(child, depth + 1);
    }
  };
  walk('', 1);
  return found;
}

/** Makes the links of a backup once all of its files are there: in the folders that can have some, and none behind another link. */
export function makeLinks(stagedHomeDir: string, { links, sameFiles }: Pick<Manifest, 'links' | 'sameFiles'>): void {
  const root = realPath(stagedHomeDir);
  const placeOf = (path: string): string => {
    const parts = path.split('/');
    if (parts.some((part) => part === '' || part === '.' || part === '..') || path.includes('\0') || isForbiddenHomePath(path)) {
      throw new Error(`Refused a link with the name "${path}" in the backup`);
    }
    return join(root, ...parts);
  };
  for (const { path, as } of sameFiles) {
    if (!path.startsWith(`${ATTACHMENTS}/`) || !as.startsWith(`${ATTACHMENTS}/`)) throw new Error(`Refused a second name for "${as}" in the backup: "${path}"`);
    const [file, there] = [placeOf(path), placeOf(as)];
    // It was deleted while the backup was made.
    if (!existsSync(there)) continue;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    try {
      linkSync(there, file);
    } catch {
      copyFileSync(there, file);
    }
  }
  const wanted = links.map(({ path, target }) => {
    const [top = '', ...rest] = path.split('/');
    if (!DURABLE_HOME_DIRS.includes(top) || rest.length === 0 || (top === PLUGIN_HOMES && rest.length < 2)) throw new Error(`Refused a link outside of the folders that can have one: "${path}"`);
    const link = placeOf(path);
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    return { link, target, folder: WORKED_IN.includes(top) ? undefined : join(root, top) };
  });
  for (const { link, target, folder } of wanted) {
    if (realPath(dirname(link)) !== dirname(link)) throw new Error(`Refused a link behind another one: "${link}"`);
    if (folder !== undefined && !isInside(resolve(dirname(link), target), folder)) throw new Error(`Refused a link that leads out of its folder: "${link}"`);
    try {
      symlinkSync(target, link);
    } catch (err) {
      // Windows lets only some accounts make links.
      if (process.platform !== 'win32') throw err;
    }
  }
  for (const { link, folder } of wanted) {
    if (folder !== undefined && existsSync(link) && !isInside(realPath(link), folder)) throw new Error(`Refused a link that leads out of its folder: "${link}"`);
  }
}
