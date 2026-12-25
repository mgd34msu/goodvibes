import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { setImmediate as othersFirst } from 'node:timers/promises';
import { z } from 'zod';
import { readRegularFileNoFollow, roomForEntry, validateAndNormalizeTarPath, type TarEntryInput } from './backup-archive.ts';

/** The home folders of the commands that plugins and hook packs run. */
const HOMES = 'plugin-homes';

/** What programs fill again by themselves. */
const CACHE_NAMES: ReadonlySet<string> = new Set(['.cache', '__pycache__']);
const CACHES: ReadonlySet<string> = new Set([
  'Library/Caches', '.npm/_cacache', '.yarn/cache', '.yarn/berry/cache', '.bun/install/cache', '.cargo/registry/cache',
  '.gradle/caches', 'go/pkg/mod/cache',
]);
/** Programs mark a folder as a cache with this file, see https://bford.info/cachedir/. */
const CACHE_TAG = 'CACHEDIR.TAG';

const MissingPluginHomeSchema = z.object({
  kind: z.enum(['plugin', 'hook-pack']),
  id: z.string(),
  /** Says it about the folder as "it". */
  reason: z.string(),
});
export type MissingPluginHome = Readonly<z.infer<typeof MissingPluginHomeSchema>>;

const LinkSchema = z.object({ path: z.string().min(1), target: z.string().min(1) });
type Link = Readonly<z.infer<typeof LinkSchema>>;

/** An archive holds no links itself, so they are in its manifest. Backups of 4.4.0 and older have neither. */
export const PluginHomesInManifestSchema = z.object({
  pluginHomeLinks: z.array(LinkSchema).default([]),
  missingPluginHomes: z.array(MissingPluginHomeSchema).default([]),
});

interface Room {
  readonly entries: number;
  readonly bytes: number;
}

interface FoundHome {
  readonly kind: MissingPluginHome['kind'];
  readonly id: string;
  readonly root: string;
  readonly files: { readonly path: string; readonly isProgram: boolean }[];
  readonly emptyFolders: string[];
  readonly links: Link[];
  bytes: number;
}

class CannotHold extends Error {}

const TOO_LARGE = 'it is too large';

const countOf = (home: FoundHome): number => home.files.length + home.emptyFolders.length + home.links.length;

/** Looks through a home folder and stops as soon as it is more than fits. */
async function lookThrough(home: FoundHome, top: string, room: Room): Promise<void> {
  const refuseName = (path: string): never => {
    throw new CannotHold(`a backup can't hold a file with the name "${path.slice(top.length + 1)}"`);
  };
  const take = (path: string, bytes: number): void => {
    try {
      validateAndNormalizeTarPath(path, false);
    } catch {
      refuseName(path);
    }
    home.bytes += roomForEntry(path, bytes);
    if (home.bytes > room.bytes || countOf(home) >= room.entries) throw new CannotHold(TOO_LARGE);
  };
  const walk = async (dir: string, path: string): Promise<void> => {
    await othersFirst();
    const names = readdirSync(dir);
    if (path !== top && names.includes(CACHE_TAG)) return;
    if (path !== top && names.length === 0) {
      take(path, 0);
      home.emptyFolders.push(path);
    }
    for (const name of names) {
      const child = join(dir, name);
      const childPath = `${path}/${name}`;
      if (CACHE_NAMES.has(name) || CACHES.has(childPath.slice(top.length + 1)) || /\.gvbackup$/i.test(name)) continue;
      const there = lstatSync(child, { throwIfNoEntry: false });
      if (!there) {
        // Either it has just been deleted, or its name isn't text.
        if (name.includes('\uFFFD')) refuseName(childPath);
        continue;
      }
      if (there.isDirectory()) {
        await walk(child, childPath);
      } else if (there.isFile()) {
        take(childPath, there.size);
        home.files.push({ path: childPath, isProgram: (there.mode & 0o100) !== 0 });
      } else if (there.isSymbolicLink()) {
        const target = readlinkSync(child);
        take(childPath, Buffer.byteLength(target));
        // The home folder may lie somewhere else once the backup has been imported.
        const isInHome = isAbsolute(target) && (target === home.root || target.startsWith(`${home.root}/`));
        home.links.push({ path: childPath, target: isInHome ? relative(dir, target) || '.' : target });
      }
    }
  };
  await walk(home.root, top);
}

const whyNot = (err: unknown): string => (err instanceof CannotHold
  ? err.message
  : `it could not be read (${err instanceof Error ? err.message : String(err)})`);

function idOf(folder: string): { readonly kind: MissingPluginHome['kind']; readonly id: string } | undefined {
  let name = '';
  try {
    name = decodeURIComponent(folder);
  } catch {
    return undefined;
  }
  for (const kind of ['plugin', 'hook-pack'] as const) {
    if (name.startsWith(`${kind}-`)) return { kind, id: name.slice(kind.length + 1) };
  }
  return undefined;
}

/**
 * What a backup holds of the home folders of plugins and hook packs: each one as a whole without its caches, or not at
 * all. The small ones come first, so that as many as possible fit.
 */
export async function collectPluginHomes(dataDir: string, room: Room, mtimeSec: number): Promise<{
  readonly entries: readonly TarEntryInput[];
  readonly links: readonly Link[];
  readonly missing: readonly MissingPluginHome[];
}> {
  const entries: TarEntryInput[] = [];
  const links: Link[] = [];
  const missing: MissingPluginHome[] = [];
  const homes: FoundHome[] = [];
  const all = join(dataDir, HOMES);
  for (const entry of existsSync(all) ? readdirSync(all, { withFileTypes: true }) : []) {
    const whose = idOf(entry.name);
    if (!entry.isDirectory() || !whose) continue;
    const home: FoundHome = { ...whose, root: realpathSync(join(all, entry.name)), files: [], emptyFolders: [], links: [], bytes: 0 };
    try {
      await lookThrough(home, `${HOMES}/${entry.name}`, room);
      homes.push(home);
    } catch (err) {
      missing.push({ ...whose, reason: whyNot(err) });
    }
  }
  let left = room;
  for (const home of homes.sort((a, b) => a.bytes - b.bytes)) {
    try {
      if (countOf(home) > left.entries || home.bytes > left.bytes) throw new CannotHold(TOO_LARGE);
      const mine: TarEntryInput[] = home.emptyFolders.map(
        (path) => ({ path: `home/${path}`, type: 'directory', data: Buffer.alloc(0), mode: 0o700, mtimeSec }),
      );
      let bytes = 0;
      for (const { path, isProgram } of home.files) {
        await othersFirst();
        const file = join(home.root, ...path.split('/').slice(2));
        if (!lstatSync(file, { throwIfNoEntry: false })) continue;
        const data = readRegularFileNoFollow(file, left.bytes, home.root);
        // A command of the plugin may be writing to it just now.
        bytes += roomForEntry(path, data.byteLength);
        if (bytes > left.bytes) throw new CannotHold(TOO_LARGE);
        mine.push({ path: `home/${path}`, data, mode: isProgram ? 0o700 : 0o600, mtimeSec });
      }
      entries.push(...mine);
      links.push(...home.links);
      left = { entries: left.entries - countOf(home), bytes: left.bytes - Math.max(bytes, home.bytes) };
    } catch (err) {
      missing.push({ kind: home.kind, id: home.id, reason: whyNot(err) });
    }
  }
  return { entries, links, missing };
}

/** Makes the links of a backup once all of its files are there: only in home folders, and none behind another link. */
export function makePluginHomeLinks(stagedHomeDir: string, links: readonly Link[]): void {
  const root = realpathSync(stagedHomeDir);
  const wanted = links.map(({ path, target }) => {
    const parts = validateAndNormalizeTarPath(path, false).split('/');
    if (parts[0] !== HOMES || parts.length < 3) throw new Error(`Refused a link outside of the home folders of plugins: "${path}"`);
    const link = join(root, ...parts);
    mkdirSync(dirname(link), { recursive: true, mode: 0o700 });
    return { link, target };
  });
  for (const { link, target } of wanted) {
    if (realpathSync(dirname(link)) !== dirname(link)) throw new Error(`Refused a link behind another one: "${link}"`);
    try {
      symlinkSync(target, link);
    } catch (err) {
      // Windows lets only some accounts make links.
      if (process.platform !== 'win32') throw err;
    }
  }
}

/** The home folders that a prepared import has. Each takes the place of the one that is there as a whole. */
export function pluginHomesIn(stagedHomeDir: string): readonly string[] {
  const all = join(stagedHomeDir, HOMES);
  return existsSync(all) ? readdirSync(all).map((folder) => `${HOMES}/${folder}`) : [];
}
