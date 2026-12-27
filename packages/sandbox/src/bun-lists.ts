import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { dirname, join } from 'node:path';
import { startForAfterEnd } from './backends.ts';
import forArm64 from './bun-lists-arm64.so' with { type: 'file' };
import forX64 from './bun-lists-x64.so' with { type: 'file' };
import { inShell } from './git-finds-settings.ts';
import { folderWith, hashOf, keptFolder, keptIn } from './git-identity.ts';
import { isPreloaded, libraryFor } from './preloaded.ts';
import { removeWithContents, showWay } from './session-folder.ts';

/**
 * Bun lists every folder on the way to a file, from the top one on, and finds no packages and runs no script when it may not.
 * Where Landlock is alone, a command can't list a folder that has something closed in it, such as the home folder, because it
 * could then list what is closed as well.
 *
 * So for each of these folders there is another one, with a link for each name in the real one, and Bun opens that instead: by
 * a small library (`bun-lists.c`). It is loaded into Bun and into the shells that start it. Where another program starts Bun, a
 * script that comes first on `PATH` sees to it. The links are brought up to date before each command, and while one runs as
 * soon as a name changes, so that nobody has to be asked, and a Bun that goes on after GoodVibes has ended works too.
 */
export interface BunLists {
  readonly library: string;
  /** What `GV_BUN` names: the scripts, and the ways to the lists. */
  readonly place: string;
  /** What the command has to be able to read for it. */
  readonly readable: readonly string[];
}

/** Where the scripts are in that folder. */
export const BUN_SCRIPTS = 'bin';

/** Programs that take the library as they start, because they start Bun themselves or are it. For others, the scripts come first on `PATH`. */
export const TAKES_LIBRARY = /^(?:(?:ba|da|z|a)?sh|env|bun(?:x|-.*)?)$/;

/** Some drives note only every other second when something has changed. */
const STAMP_MS = 2000;
/** So many changes that come all at once are looked at together. */
const TOGETHER_MS = 50;
/** A folder that never rests is looked at again before the next command. */
const TRIES = 3;

/** The list of one folder, for all commands of this process. */
class FolderList {
  /** When the names in it had changed for the last time, if they are all in the list. */
  private listed: bigint | undefined;
  private watched: { readonly watcher: FSWatcher; readonly folder: string } | undefined;
  private isDue = false;

  constructor(private readonly folder: string, readonly at: string) {}

  /** Whether the list is there, with the names that are in the folder now. */
  refresh(): boolean {
    try {
      let { dev, ino, mtimeNs } = statSync(this.folder, { bigint: true });
      if (this.watched?.folder !== `${dev}:${ino}`) this.watch(`${dev}:${ino}`);
      else if (mtimeNs === this.listed && statSync(this.at, { throwIfNoEntry: false })) return true;
      this.listed = undefined;
      for (let tries = 0; tries < TRIES; tries += 1) {
        this.write(readdirSync(this.folder));
        const before = mtimeNs;
        ({ mtimeNs } = statSync(this.folder, { bigint: true }));
        if (mtimeNs !== before) continue;
        // One more change could have the same time as this one.
        if (Math.abs(Date.now() - Number(mtimeNs / 1_000_000n)) > STAMP_MS) this.listed = mtimeNs;
        break;
      }
      return true;
    } catch {
      return false;
    }
  }

  private write(names: readonly string[]): void {
    mkdirSync(this.at, { recursive: true, mode: 0o700 });
    const old = new Set(readdirSync(this.at));
    for (const name of names) if (!old.delete(name)) ifPossible(() => symlinkSync(join(this.folder, name), join(this.at, name)));
    for (const name of old) ifPossible(() => unlinkSync(join(this.at, name)));
  }

  private watch(folder: string): void {
    this.watched?.watcher.close();
    this.watched = undefined;
    ifPossible(() => {
      const watcher = watch(this.folder, { persistent: false }, () => {
        if (this.isDue) return;
        this.isDue = true;
        setTimeout(() => {
          this.isDue = false;
          this.refresh();
        }, TOGETHER_MS).unref();
      });
      this.watched = { watcher, folder };
      watcher.on('error', () => {
        watcher.close();
        if (this.watched?.watcher === watcher) this.watched = undefined;
      });
    });
  }
}

/** Another process of GoodVibes may have done it just now, and a name that isn't text can't be made. */
function ifPossible(act: () => void): void {
  try {
    act();
  } catch {
    // It stays as it is.
  }
}

const lists = new Map<string, FolderList>();
const libraries = new Map<string, string | null>();

/** The library, where programs can load it. Null if they can't. */
function libraryIn(home: string): string | null {
  const known = libraries.get(home);
  if (known !== undefined) return known;
  let library: string | null = null;
  const file = libraryFor(forX64, forArm64);
  if (file !== null) {
    const content = readFileSync(file);
    const folder = keptFolder(home, `bun-lists-${hashOf(content)}`, [['bun-lists.so', content]]);
    if (folder !== null && isPreloaded(join(folder, 'bun-lists.so'))) library = join(folder, 'bun-lists.so');
    else {
      ifPossible(() => {
        const own = mkdtempSync('/tmp/goodvibes-');
        startForAfterEnd(['sh', '-c', 'cat > /dev/null; rm -rf "$1"', 'sh', own]);
        const other = join(own, 'bun-lists.so');
        writeFileSync(other, content, { mode: 0o600 });
        if (isPreloaded(other)) library = other;
      });
    }
  }
  libraries.set(home, library);
  return library;
}

/** What each folder with the scripts is called, with 32 letters after it. A GoodVibes that runs in a command of another one has more of them on `PATH`. */
const NAME = 'goodvibes-bun-';

/** Comes before Bun on `PATH`, for what the library isn't loaded into. */
const script = (place: string, library: string): string => `#!/bin/sh
# Bun, for a command of GoodVibes: some folders on the way to its files can't be listed, so it gets a list of the names in them.
gv_name=\${0##*/}
gv_rest=$PATH:
while [ -n "$gv_rest" ]; do
  gv_next=\${gv_rest%%:*}
  gv_next=\${gv_next:-.}/$gv_name
  gv_rest=\${gv_rest#*:}
  case $gv_next in */${NAME}${'?'.repeat(32)}/*) continue ;; esac
  [ -f "$gv_next" ] && [ -x "$gv_next" ] || continue
  export LD_PRELOAD="\${LD_PRELOAD:+$LD_PRELOAD:}${library}" GV_BUN=${inShell(place)}
  exec "$gv_next" "$@"
done
echo "$gv_name: not found" >&2
exit 127
`;

/** Where those have been deleted already whose project is gone. */
const cleared = new Set<string>();

/** What stands in for the folder of a session in a command without one: there is one for each project. */
function folderFor(own: string, project: string): string {
  const all = join(own, 'projects');
  const folder = join(all, hashOf(project));
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  ifPossible(() => symlinkSync(project, join(folder, 'project')));
  if (!cleared.has(all)) {
    cleared.add(all);
    for (const name of readdirSync(all)) if (!existsSync(join(all, name, 'project'))) void removeWithContents(join(all, name)).catch(() => {});
  }
  return folder;
}

/**
 * What Bun needs in a command that can't list `folders`. Of what lies above `projects`, where the command works, Bun sees only the
 * way to them otherwise. `session` is the folder of `sessionFolder`. Null where nothing can be loaded into a program.
 */
export function listsForBun(home: string, session: string | undefined, folders: readonly string[], projects: readonly string[]): BunLists | null {
  const kept = keptIn(home);
  const library = kept === null ? null : libraryIn(home);
  if (kept === null || library === null) return null;
  const own = join(dirname(kept), 'bun-lists');
  const all = session ?? folderFor(own, projects[0] ?? home);
  const root = join(own, 'folders');
  const readable: string[] = [];
  for (const folder of folders) {
    const key = `${root}\0${folder}`;
    let list = lists.get(key);
    if (!list) {
      // None of the names is that of another list. `bun-lists.c` goes the same way.
      const at = join(root, ...folder.split('/').filter((name) => name !== '').flatMap((name) => ['d', name]), 'l');
      lists.set(key, list = new FolderList(folder, at));
    }
    if (list.refresh()) readable.push(list.at);
  }
  // The name goes by what is in it, and the scripts name the folder.
  const name = `${NAME}${hashOf([script('', library), root, ...projects].join('\0'))}`;
  const bun = script(join(all, name), library);
  const place = folderWith(all, name, [
    [`${BUN_SCRIPTS}/bun`, bun, 0o700],
    [`${BUN_SCRIPTS}/bunx`, bun, 0o700],
    // Where there is no Node, Bun stands in for it in its own scripts.
    ['node/node', bun, 0o700],
  ]);
  if (place === null) return null;
  ifPossible(() => symlinkSync(root, join(place, 'lists')));
  for (const project of projects) showWay(join(place, 'way'), project);
  return { library, place, readable: [dirname(library), place, ...readable] };
}
