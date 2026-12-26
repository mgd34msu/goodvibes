/*
 * What of a home folder is in a backup: the databases, the files and folders GoodVibes keeps for the user, and the home
 * folders of the commands that plugins and hook packs run. What is left out on purpose is named with its reason.
 */
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync, type Stats,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setImmediate as othersFirst } from 'node:timers/promises';
import { z } from 'zod';
import { HOME_REPLACEMENT_NAMES } from '@goodvibes/sandbox';
import { roomForEntry, validateAndNormalizeTarPath, type ArchiveEntry } from './backup-archive.ts';

/** What GoodVibes works with all the time. A backup has a copy of each that was made in one go. */
export const LIVE_DATABASES = ['goodvibes.db', 'decisions.db', 'usage.db'] as const;

export const DURABLE_HOME_FILES: readonly string[] = [
  'providers.json', 'mcp-tool-pins.json', 'calibration.json', 'gate-calibration.json',
  'context-window-overrides.json', 'plugin-trust.json', 'plugin-skill-bundles.json',
  'headless-intake-journal.json', 'bookmarks.json', 'cli-history.json', 'worktree-folds.json', 'keybindings.json',
  'hosts.json', 'managed-policy.json', 'acp-accounts.json', 'program-models.json', 'usage-view.json', 'plugin-builds.json',
];

/** The home folders of the commands that plugins and hook packs run. */
const PLUGIN_HOMES = 'plugin-homes';
const CODE_INDEXES = 'code-indexes';

export const DURABLE_HOME_DIRS: readonly string[] = [
  'compaction-snapshots', 'ecosystem', 'skills', 'saved-blocks', 'themes', 'archives', PLUGIN_HOMES,
];

/** What a version that was undone has left beside a database, with what the version now has no place for. */
export const isKeptDatabase = (name: string): boolean => /^(?:goodvibes|decisions|usage)\.db\.from-[\w.-]+$/.test(name);

/** The folder of the pictures and PDFs that tools gave the model, each once, and beside it one for every conversation. */
const ATTACHMENTS = 'attachments';
const SEEN = 'seen';

const FORBIDDEN_TOP_LEVEL_NAMES: ReadonlySet<string> = new Set([
  'daemon.json', 'lifecycle.json', 'locks', 'cache', 'worktrees', 'backups', ...HOME_REPLACEMENT_NAMES,
]);

/** What no backup holds, whoever has made it: it belongs to the installation that runs, or to its key. */
export function isForbiddenHomePath(path: string): boolean {
  const first = (path.split('/')[0] ?? '').toLowerCase();
  return FORBIDDEN_TOP_LEVEL_NAMES.has(first) || /^(?:owner\.|secrets\.)/.test(first) || /\.gvbackup$/i.test(path);
}

const MADE_AGAIN = 'GoodVibes makes it again';
const LEFT_OUT_AT_THE_TOP: ReadonlyMap<string, string> = new Map([
  ['cache', MADE_AGAIN],
  [CODE_INDEXES, MADE_AGAIN],
  ['opened-files', MADE_AGAIN],
  ['backups', 'a backup does not hold other ones'],
  ['worktrees', 'the working folders belong to their projects'],
  ['browser', "the profiles of the agent's browser belong to this computer"],
  ['plugin-logs', 'it only holds the logs of plugins'],
  ['session-tmp', 'it only holds temporary files'],
]);

/** Belongs to the installation that runs, not to what the user has. The keys and passwords are in the backup another way. */
const isOfThisInstallation = (name: string): boolean =>
  /^(?:owner\.|secrets\.|daemon\.json$|lifecycle\.json$|locks$|tmp$|runtime$)/i.test(name)
  || /-(?:wal|shm|journal)$/.test(name)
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
const CACHES: ReadonlySet<string> = new Set([
  'Library/Caches', '.npm/_cacache', '.yarn/cache', '.yarn/berry/cache', '.bun/install/cache', '.cargo/registry/cache',
  '.gradle/caches', 'go/pkg/mod/cache',
]);
/** Programs mark a folder as a cache with this file, see https://bford.info/cachedir/. */
const CACHE_TAG = 'CACHEDIR.TAG';

const LeftOutSchema = z.object({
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
  /** How much is in the archive at most. */
  bytes: z.number().int().nonnegative().optional(),
  links: z.array(LinkSchema).default([]),
  sameFiles: z.array(SameFileSchema).default([]),
  /** The names in the archive that stand for another one, because it has a backslash. */
  escapedPaths: z.array(z.string()).default([]),
  leftOut: z.array(LeftOutSchema).default([]),
});
export type Manifest = z.infer<typeof ManifestSchema>;

/** Older versions take no backup that has a name with a backslash. */
const escapeName = (path: string): string => path.replaceAll('%', '%25').replaceAll('\\', '%5C');
export const unescapeName = (path: string): string => path.replaceAll('%5C', '\\').replaceAll('%25', '%');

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

  constructor(private readonly home: string) {}

  leave(path: string, reason: string): void {
    this.leftOut.push({ path, reason });
  }

  private nameInArchive(path: string, bytes: number): string {
    const name = path.includes('\\') ? escapeName(path) : path;
    if (name !== path) this.escapedPaths.push(name);
    this.bytes += roomForEntry(`home/${name}`, bytes);
    return `home/${validateAndNormalizeTarPath(name, false)}`;
  }

  file(path: string, there: Stats, folder: string): void {
    this.entries.push({ type: 'file', path: this.nameInArchive(path, there.size), mode: modeOf(there), file: join(this.home, ...path.split('/')), folder });
    this.files.push(path);
  }

  link(path: string, target: string): void {
    this.links.push({ path, target });
    this.bytes += roomForEntry(path, Buffer.byteLength(target));
  }

  /** A link comes along when it stays in the folder. A plugin's commands may have made any link in their home folder. */
  private addLink(path: string, link: string, top: string, mayLeadOut: boolean): void {
    const target = readlinkSync(link);
    const lexical = resolve(dirname(link), target);
    let actual = lexical;
    try {
      actual = realpathSync(link);
    } catch {
      // It leads nowhere now.
    }
    const staysIn = isInside(lexical, top) && isInside(actual, top);
    if (!staysIn && !mayLeadOut) this.leave(path, `it is a link to "${target}", which is somewhere else`);
    // The home folder may lie somewhere else once the backup has been imported.
    else this.link(path, isAbsolute(target) && isInside(lexical, top) ? relative(dirname(link), lexical) || '.' : target);
  }

  /** Everything in a folder. `top` is the one that links may not lead out of; `isPluginHome` when programs write to it. */
  async folder(path: string, top: string, isPluginHome: boolean): Promise<void> {
    await othersFirst();
    const at = join(this.home, ...path.split('/'));
    const inTop = relative(top, at).split(sep).join('/');
    let names: string[];
    try {
      names = readdirSync(at).sort();
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.leave(path, whyUnreadable(err));
      return;
    }
    if (isPluginHome && inTop !== '' && names.includes(CACHE_TAG)) return this.leave(path, 'it is a cache');
    if (names.length === 0) this.entries.push({ type: 'directory', path: this.nameInArchive(path, 0), mode: 0o700 });
    for (const name of names) {
      const childPath = `${path}/${name}`;
      const child = join(at, name);
      const there = lstatSync(child, { throwIfNoEntry: false });
      if (!there) {
        // Either it has just been deleted, or its name isn't text.
        if (name.includes('\uFFFD')) this.leave(childPath, 'its name is not text');
      } else if (isPluginHome && (CACHE_NAMES.has(name) || CACHES.has(inTop === '' ? name : `${inTop}/${name}`))) {
        this.leave(childPath, 'it is a cache');
      } else if (/\.gvbackup$/i.test(name)) {
        this.leave(childPath, 'a backup does not hold other ones');
      } else if (there.isDirectory()) {
        await this.folder(childPath, top, isPluginHome);
      } else if (there.isFile()) {
        this.file(childPath, there, top);
      } else if (there.isSymbolicLink()) {
        this.addLink(childPath, child, top, isPluginHome);
      } else {
        this.leave(childPath, 'it is neither a file nor a folder');
      }
    }
  }

  /** The pictures and PDFs that conversations still need, each once. */
  seenFiles(): void {
    const all = join(this.home, ATTACHMENTS);
    const first = new Map<string, string>();
    let isMore = false;
    for (const folder of readdirSync(all, { withFileTypes: true }).filter((entry) => entry.isDirectory()).sort((a, b) => Number(b.name === SEEN) - Number(a.name === SEEN))) {
      for (const name of readdirSync(join(all, folder.name)).sort()) {
        if (folder.name !== SEEN && (!name.startsWith('seen-') || name.endsWith('.new'))) {
          isMore = true;
          continue;
        }
        const path = `${ATTACHMENTS}/${folder.name}/${name}`;
        const there = lstatSync(join(all, folder.name, name), { throwIfNoEntry: false });
        if (!there?.isFile()) continue;
        const id = `${there.dev}:${there.ino}`;
        const as = first.get(id);
        if (as !== undefined) {
          this.sameFiles.push({ path, as });
          continue;
        }
        first.set(id, path);
        this.file(path, there, join(all, folder.name));
      }
    }
    if (isMore) this.leave(`${ATTACHMENTS}, apart from ${SEEN}`, MADE_AGAIN);
  }
}

/** Looks through a home folder, whose path has no links in it. Nothing of it is read before the backup is written. */
export async function lookThroughHome(home: string, withCodeIndexes: boolean): Promise<HomeContent> {
  const content = new Content(home);
  for (const name of readdirSync(home).sort()) {
    const there = lstatSync(join(home, name), { throwIfNoEntry: false });
    if (!there || (isOfThisInstallation(name) && !isKeptDatabase(name))) continue;
    const isWantedFolder = DURABLE_HOME_DIRS.includes(name) || name === ATTACHMENTS || (withCodeIndexes && name === CODE_INDEXES);
    const isDatabase = LIVE_DATABASES.some((database) => database === name);
    const isWantedFile = isDatabase || DURABLE_HOME_FILES.includes(name) || isKeptDatabase(name);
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
      content.seenFiles();
    } else if (name === CODE_INDEXES) {
      for (const entry of readdirSync(join(home, name), { withFileTypes: true }).filter((there) => there.isFile())) {
        const path = `${name}/${entry.name}`;
        if (entry.name.endsWith('.sqlite')) content.codeIndexes.push(path);
        else if (!/-(?:wal|shm|journal)$/.test(entry.name)) content.file(path, lstatSync(join(home, name, entry.name)), join(home, name));
      }
    } else if (name === PLUGIN_HOMES) {
      for (const entry of readdirSync(join(home, name), { withFileTypes: true })) {
        if (entry.isDirectory()) await content.folder(`${name}/${entry.name}`, realpathSync(join(home, name, entry.name)), true);
      }
    } else {
      await content.folder(name, join(home, name), false);
    }
  }
  return content;
}

const WHOLE_FOLDERS: readonly RegExp[] = [/^plugin-homes\/[^/]+$/, /^skills\/[^/]+$/, /^ecosystem\/[^/]+\/[^/]+$/];

/**
 * The folders of a prepared import that take the place of the ones there with everything in them: the home folder of a
 * plugin, a plugin, a skill. A mix of two versions of one would neither work nor match what the user has trusted.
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
  const root = realpathSync(stagedHomeDir);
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
    return { link, target, folder: top === PLUGIN_HOMES ? undefined : join(root, top) };
  });
  for (const { link, target, folder } of wanted) {
    if (realpathSync(dirname(link)) !== dirname(link)) throw new Error(`Refused a link behind another one: "${link}"`);
    if (folder !== undefined && !isInside(resolve(dirname(link), target), folder)) throw new Error(`Refused a link that leads out of its folder: "${link}"`);
    try {
      symlinkSync(target, link);
    } catch (err) {
      // Windows lets only some accounts make links.
      if (process.platform !== 'win32') throw err;
    }
  }
  for (const { link, folder } of wanted) {
    if (folder !== undefined && existsSync(link) && !isInside(realpathSync(link), folder)) throw new Error(`Refused a link that leads out of its folder: "${link}"`);
  }
}
